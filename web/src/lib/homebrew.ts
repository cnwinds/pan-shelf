// 拖进对话框的 param.json 在浏览器里解析。规则和 server/homebrew.mjs 的 parseParam 一致，改了要两边一起改
export interface ParamInfo { serial: string; name: string; version: string }

// 简体中文的语言键：zh-Hans、zh-CN、zh-SG、zh_Hans_CN 这类
const isSimplified = (key: string) => {
  const k = key.toLowerCase().replace(/_/g, '-');
  return k === 'zh' || k === 'zh-cn' || k === 'zh-sg' || k.startsWith('zh-hans');
};

type Loc = Record<string, { titleName?: unknown } | undefined>;

function pickName(param: { localizedParameters?: unknown }): string {
  const loc = (param.localizedParameters && typeof param.localizedParameters === 'object' ? param.localizedParameters : {}) as Loc & { defaultLanguage?: unknown };
  const titleOf = (key: string) => {
    const v = loc[key];
    return v && typeof v.titleName === 'string' ? v.titleName.trim() : '';
  };
  const keys = Object.keys(loc).filter(k => loc[k] && typeof loc[k] === 'object');
  const zh = keys.find(k => isSimplified(k) && titleOf(k));
  if (zh) return titleOf(zh);
  const dl = String(loc.defaultLanguage || '').toLowerCase();
  const def = keys.find(k => k.toLowerCase() === dl && titleOf(k));
  if (def) return titleOf(def);
  const first = keys.find(titleOf);
  return first ? titleOf(first) : '';
}

export function parseParam(text: string): ParamInfo {
  const param = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!param || typeof param !== 'object') throw new Error('不是 JSON 对象');
  return {
    serial: String(param.titleId || '').trim().toUpperCase(),
    name: pickName(param),
    version: String(param.contentVersion || '').trim(),
  };
}

export function readFileText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error(`读不了 ${file.name}`));
    r.readAsText(file, 'utf-8');
  });
}

/** 文件内容的 base64（不带 data: 前缀） */
export function readFileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(new Error(`读不了 ${file.name}`));
    r.readAsDataURL(file);
  });
}

/** 预览用的 data 地址；按文件头认图片类型 */
export function iconSrc(b64: string): string {
  const mime = b64.startsWith('/9j/') ? 'image/jpeg' : b64.startsWith('R0lG') ? 'image/gif' : b64.startsWith('UklGR') ? 'image/webp' : 'image/png';
  return `data:${mime};base64,${b64}`;
}
