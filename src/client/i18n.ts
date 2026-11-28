/**
 * 浏览器端 i18n 运行时：语言状态、字典查表、<html lang> 与静态文案替换。
 *
 * 用法约定
 *  - 静态/模板文案：`el('div', 'x', '设置')` 里的文案会被 `el()` 统一过一遍 `tr()`，无需改调用点。
 *  - 拼接文案：`tf('第 {n} 步', { n: 2 })`（模板用中文原文，字典里给带 `{n}` 的译文）。
 *  - 切换语言后需要重绘的动态区域：用 `onLangChange(fn)` 注册重绘回调。
 *  - 字典 key 是中文原文；查不到就原样返回，漏译只会残留中文，不会露出 key。
 */
import { DEFAULT_LANG, LANGS, normalizeLang, type LangDef } from '../shared/i18n.js';
import { deDE } from './locales/de-DE.js';
import { enUS } from './locales/en-US.js';
import { esES } from './locales/es-ES.js';
import { frFR } from './locales/fr-FR.js';
import { jaJP } from './locales/ja-JP.js';
import { koKR } from './locales/ko-KR.js';
import { zhTW } from './locales/zh-TW.js';

/** 各语言的字典（key = 中文原文）。新增语言在这里登记。 */
const DICTS: Record<string, Record<string, string>> = {
  'zh-TW': zhTW,
  'en-US': enUS,
  'ja-JP': jaJP,
  'ko-KR': koKR,
  'de-DE': deDE,
  'fr-FR': frFR,
  'es-ES': esES,
};

const CJK = /[\u3400-\u9fff\uff00-\uffef]/;

let currentLang: string = DEFAULT_LANG;
const listeners: Array<() => void> = [];

/** 当前语言 id（BCP-47）。 */
export function getLang(): string {
  return currentLang;
}

/** 语言列表（向导/设置里的下拉与按钮用它渲染）。 */
export function langOptions(): LangDef[] {
  return LANGS;
}

/**
 * 切换语言：返回是否真的变了。变了就同步 <html lang> 并通知重绘回调。
 * 传未知语言会回退默认语言（不抛错）。
 */
export function setLang(id: string): boolean {
  const next = normalizeLang(id);
  if (next === currentLang) return false;
  currentLang = next;
  applyDocumentLang();
  for (const fn of listeners.slice()) {
    try {
      fn();
    } catch {
      /* 单个回调失败不影响其它重绘 */
    }
  }
  return true;
}

/** 注册「语言变了」回调（返回取消注册的函数）。 */
export function onLangChange(fn: () => void): () => void {
  listeners.push(fn);
  return () => {
    const i = listeners.indexOf(fn);
    if (i >= 0) listeners.splice(i, 1);
  };
}

/** 同步 <html lang> 与 data-lang（CSS 可据此做语言相关微调）。 */
export function applyDocumentLang(): void {
  const html = document.documentElement;
  if (html.getAttribute('lang') !== currentLang) html.setAttribute('lang', currentLang);
  if (html.getAttribute('data-lang') !== currentLang) html.setAttribute('data-lang', currentLang);
}

/** 单串翻译：查字典，未命中返回中文原文（中文模式下原样返回）。 */
/** 分段兜底的匹配器：语言切换后重建一次。 */
let segLang = '';
let segRe: RegExp | null = null;
let segMap: Record<string, string> = {};

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 重建「分段兜底」表：只取 ≥4 字的纯中文 key（不含 `{占位符}`、不含 ASCII）。
 *
 * 为什么需要：拼接串（如 `'工具: ' + name`、`'已删除插件：' + id`）整串在字典里查不到，
 * 只能把其中能识别的 UI 片段逐段译掉，变量值（名称/路径/服务端消息）保持原样。
 * 取 ≥4 字是为了避免「我」「标题」这类超短 key 命中用户正文里的普通用词。
 */
function ensureSeg(): void {
  if (segLang === currentLang) return;
  segLang = currentLang;
  segRe = null;
  segMap = {};
  const dict = DICTS[currentLang];
  if (!dict) return;
  const keys: string[] = [];
  for (const k of Object.keys(dict)) {
    if (k.length < 4) continue;
    if (k.indexOf('{') >= 0) continue;
    if (/[A-Za-z0-9]/.test(k)) continue;
    keys.push(k);
  }
  if (!keys.length) return;
  keys.sort((a, b) => b.length - a.length);
  for (const k of keys) segMap[k] = dict[k];
  segRe = new RegExp(keys.map(escapeRe).join('|'), 'g');
}

export function tr(zh: string): string {
  if (currentLang === DEFAULT_LANG || !zh) return zh;
  if (!CJK.test(zh)) return zh;
  const dict = DICTS[currentLang];
  if (!dict) return zh;
  const hit = dict[zh];
  if (hit !== undefined) return hit;
  // 整串查不到（通常是拼接串）：退化成「可识别片段逐段翻译」，其余原样保留。
  ensureSeg();
  if (!segRe) return zh;
  segRe.lastIndex = 0;
  return zh.replace(segRe, (m: string) => (segMap[m] === undefined ? m : segMap[m]));
}

/** 带占位符的翻译：模板用中文原文，字典译文里写 `{name}`，变量按名替换。 */
export function tf(template: string, vars?: Record<string, string | number>): string {
  const text = tr(template);
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (whole, key: string) => {
    const v = vars[key];
    return v === undefined ? whole : String(v);
  });
}

/** 静态 HTML 里的 i18n 钩子：data-i18n（textContent）/ data-i18n-title / data-i18n-placeholder / data-i18n-aria。 */
/** 工作记录/笔记骨架：英文界面下按行翻译模板标题与占位行（只影响展示，不改写数据）。 */
const DOC_HEADING_KEYS = new Set([
  '任务目标', '任务计划', '当前进度', '关键环境', '已改动文件', '待办', '决策与风险',
  '工作笔记', '环境与路径', '常用命令', '项目结构', '已确认的结论', '坑与解法', '待验证',
]);
const DOC_LINE_KEYS = new Set([
  '用户请求：未填',
  '用户请求：未知',
  '完成标准：未填',
  '完成标准：未知',
  '已完成：无',
  '进行中：未知',
  '阻塞：无',
  '工作目录：未知',
  '平台/工具版本：未知',
  '先把「任务计划」写出来，再按计划逐步推进',
  '决策：无',
  '风险/注意事项：无',
  'P1 （待填：把任务拆成 2~8 个可验证步骤，写完再动手）',
  '（暂无）',
  '无',
  '> 长期知识库：可复用的环境约定、命令、项目结构、坑与解法。不要记录逐轮操作流水。',
]);

export function localizeDocSkeleton(md: string): string {
  if (currentLang === DEFAULT_LANG || !md) return md;
  return md
    .split('\n')
    .map((line) => {
      const h = /^(#{1,6}\s+)(.*?)\s*$/.exec(line);
      if (h && DOC_HEADING_KEYS.has(h[2] ?? '')) return h[1] + tr(h[2] ?? '');
      const q = /^(\s*>\s*)(.*?)\s*$/.exec(line);
      if (q && DOC_LINE_KEYS.has(q[2] ?? '')) return q[1] + tr(q[2] ?? '');
      const li = /^(\s*[-*]\s+(?:\[[ xX]\]\s+)?)(.*?)\s*$/.exec(line);
      if (li && (DOC_LINE_KEYS.has(li[2] ?? '') || (li[2] ?? '').startsWith('P1 （待填'))) return li[1] + tr(li[2] ?? '');
      return line;
    })
    .join('\n');
}

export function applyStaticTexts(root: ParentNode = document): void {
  const nodes = root.querySelectorAll<HTMLElement>('[data-i18n], [data-i18n-title], [data-i18n-placeholder], [data-i18n-aria]');
  for (const node of Array.from(nodes)) {
    const text = node.getAttribute('data-i18n');
    if (text !== null) node.textContent = tr(text);
    const title = node.getAttribute('data-i18n-title');
    if (title !== null) node.setAttribute('title', tr(title));
    const ph = node.getAttribute('data-i18n-placeholder');
    if (ph !== null) node.setAttribute('placeholder', tr(ph));
    const aria = node.getAttribute('data-i18n-aria');
    if (aria !== null) node.setAttribute('aria-label', tr(aria));
  }
}
