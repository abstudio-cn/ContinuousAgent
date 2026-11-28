/**
 * 多语言支持：语言清单与规范化（服务端与浏览器共用的纯数据，不引入任何运行时依赖）。
 *
 * 设计要点
 *  - 语言 id 用 BCP-47 形态（`zh-CN` / `en-US` ...），既是 `<html lang>` 的值，也是设置里存的值。
 *  - 新增一种语言：① 在下面的 LANGS 里加一项；② 在 `src/client/locales/<id>.ts` 加一份字典
 *    （中文原文 → 译文）；③ 在 `src/client/i18n.ts` 的 DICTS 里登记。其余代码不用动。
 *  - 字典 key 用**中文原文**：查不到就回退中文原文，因此漏译只会「残留中文」，不会露出 key。
 */

export interface LangDef {
  /** BCP-47 语言标签（`<html lang>` 与设置里存的值） */
  id: string;
  /** 语言自身的名称（语言列表里显示，如 简体中文 / English / 日本語） */
  nativeName: string;
  /** 英文名（表格/日志里用） */
  englishName: string;
}

/** 已支持的语言。顺序即向导与设置里语言列表的顺序（第一个是默认语言）。 */
export const LANGS: LangDef[] = [
  { id: 'zh-CN', nativeName: '简体中文', englishName: 'Chinese (Simplified)' },
  { id: 'zh-TW', nativeName: '繁體中文', englishName: 'Chinese (Traditional)' },
  { id: 'en-US', nativeName: 'English', englishName: 'English' },
  { id: 'ja-JP', nativeName: '日本語', englishName: 'Japanese' },
  { id: 'ko-KR', nativeName: '한국어', englishName: 'Korean' },
  { id: 'de-DE', nativeName: 'Deutsch', englishName: 'German' },
  { id: 'fr-FR', nativeName: 'Français', englishName: 'French' },
  { id: 'es-ES', nativeName: 'Español', englishName: 'Spanish' },
];

/** 默认语言：中文（历史行为不变） */
export const DEFAULT_LANG = 'zh-CN';

/** 别名表：只写了主语言码时映射到具体地区变体（`en` → `en-US`）。 */
const LANG_ALIASES: Record<string, string> = {
  zh: 'zh-CN',
  'zh-hans': 'zh-CN',
  cn: 'zh-CN',
  'zh-sg': 'zh-CN',
  tw: 'zh-TW',
  'zh-hant': 'zh-TW',
  'zh-hk': 'zh-TW',
  'zh-mo': 'zh-TW',
  en: 'en-US',
  'en-us': 'en-US',
  'en-gb': 'en-US',
  ja: 'ja-JP',
  jp: 'ja-JP',
  ko: 'ko-KR',
  kr: 'ko-KR',
  de: 'de-DE',
  'de-at': 'de-DE',
  'de-ch': 'de-DE',
  fr: 'fr-FR',
  'fr-ca': 'fr-FR',
  es: 'es-ES',
  'es-mx': 'es-ES',
  'es-419': 'es-ES',
};

/** 是否是受支持的语言 id（大小写不敏感）。 */
export function isSupportedLang(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return LANGS.some((l) => l.id.toLowerCase() === value.trim().toLowerCase());
}

/**
 * 把任意输入规范化成受支持的语言 id：
 * 主语言码 / 大小写变体走别名表，仍然不认识的一律回退默认语言。
 */
export function normalizeLang(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_LANG;
  const raw = value.trim().toLowerCase();
  if (!raw) return DEFAULT_LANG;
  const direct = LANGS.find((l) => l.id.toLowerCase() === raw);
  if (direct) return direct.id;
  const alias = LANG_ALIASES[raw];
  if (alias) return alias;
  const primary = raw.split(/[-_]/)[0];
  const byPrimary = LANGS.find((l) => l.id.toLowerCase().split('-')[0] === primary);
  if (byPrimary) return byPrimary.id;
  const aliasPrimary = LANG_ALIASES[primary];
  return aliasPrimary || DEFAULT_LANG;
}

/** 语言的自身名称（未知语言回退默认语言的名称）。 */
export function langNativeName(id: string): string {
  const hit = LANGS.find((l) => l.id === normalizeLang(id));
  return hit ? hit.nativeName : DEFAULT_LANG;
}
