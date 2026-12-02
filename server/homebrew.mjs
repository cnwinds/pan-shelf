// 自制程序（盘游 docs/adr/0016）：用户用工具生成、带 param.json 的文件夹程序，自己传到网盘后在这里添加。
// 添加时把目录挪进转存目录的 <编号>/@folder，资料记在 homebrew 表，随资源库发布给盘游。
// 没有分享链接，不进 posts / links，不查商店、不按名字匹配 PlayStation-Titles。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { all, one, exec } from './db.mjs';
import * as bd from './baidu.mjs';
import { bus } from './bus.mjs';
import { listSources } from './sources.mjs';
import { HOMEBREW_DIR } from './paths.mjs';
import { normalizeDir } from './destdir.mjs';
import { syncPanInventory } from './pan-inventory.mjs';
import { uploadHomebrewCover } from './library-publish.mjs';
import { treeSize, removeEmptyDirs, parentOf } from './tasks/prune.mjs';
import { Mutex, nowIso, sleep } from './util.mjs';

const bad = (code, msg) => Object.assign(new Error(msg), { statusCode: code });

// 盘游自己的桌面图标占着这个编号
const RESERVED = 'PANP00001';
const SERIAL_RE = /^[A-Z]{4}\d{5}$/;
const SAME_TOOL_HINT = '同一个工具生成的程序常用同一个默认编号，装到主机上会互相覆盖，请在工具里换个编号';
const MAX_ICON = 4 * 1024 ** 2;
const MAX_PARAM = 1024 ** 2;
const MAX_DESC = 1500;
const FOLDER = '@folder';

const lock = new Mutex();
const lower = (s) => String(s).toLowerCase();
const samePath = (a, b) => lower(a) === lower(b);
const within = (p, root) => lower(p) === lower(root) || lower(p).startsWith(lower(root) + '/');
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);

// ---------- param.json ----------

// 简体中文的语言键：zh-Hans、zh-CN、zh-SG、zh_Hans_CN 这类
const isSimplified = (key) => {
  const k = lower(key).replace(/_/g, '-');
  return k === 'zh' || k === 'zh-cn' || k === 'zh-sg' || k.startsWith('zh-hans');
};

// 名字：localizedParameters 里先找简体中文，再用 defaultLanguage 那种语言的 titleName，再没有用第一个
function pickName(param) {
  const loc = param.localizedParameters && typeof param.localizedParameters === 'object' ? param.localizedParameters : {};
  const titleOf = (key) => (typeof loc[key]?.titleName === 'string' ? loc[key].titleName.trim() : '');
  const keys = Object.keys(loc).filter(k => loc[k] && typeof loc[k] === 'object');
  const zh = keys.find(k => isSimplified(k) && titleOf(k));
  if (zh) return titleOf(zh);
  const def = keys.find(k => lower(k) === lower(param.localizedParameters?.defaultLanguage || '') && titleOf(k));
  if (def) return titleOf(def);
  const first = keys.find(titleOf);
  return first ? titleOf(first) : '';
}

// 读出编号、名字、版本；conceptId 是工具随手填的假值，不用。网页端拖文件时的解析规则和这里一致（web/src/lib/homebrew.ts）
export function parseParam(buf) {
  const param = JSON.parse(new TextDecoder('utf-8').decode(buf));
  if (!param || typeof param !== 'object') throw new Error('不是 JSON 对象');
  return {
    serial: String(param.titleId || '').trim().toUpperCase(),
    name: pickName(param),
    version: String(param.contentVersion || '').trim(),
  };
}

const looksLikeImage = (b) => b.length >= 12 && (
  (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) ||
  (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) ||
  (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) ||
  (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP'));

const ARCHIVE_RE = /\.(zip|rar|7z)(\.\d{3})?$|\.(z|r)\d{2}$|\.\d{3}$/i;

// ---------- 读目录资料 ----------

// param.json、icon0.png 直接在目录里，或在目录的 sce_sys/ 里，或在它下面唯一子目录的 sce_sys/ 里，按这个顺序找
async function candidateDirs(entries) {
  const dirs = [entries];
  const sub = (list, name) => list.find(e => e.isdir && lower(e.name) === name);
  const sce = sub(entries, 'sce_sys');
  if (sce) dirs.push((await bd.listDir(sce.path)) || []);
  const subdirs = entries.filter(e => e.isdir);
  if (subdirs.length === 1 && subdirs[0] !== sce) {
    const inner = sub((await bd.listDir(subdirs[0].path)) || [], 'sce_sys');
    if (inner) dirs.push((await bd.listDir(inner.path)) || []);
  }
  return dirs;
}

// 返回 { path, found, serial, name, version, size, icon(Buffer 或 null), archives, warnings }。
// 都找不到 param.json 时 found 为 false，由页面让用户把文件拖进来
export async function inspect(input) {
  const dir = normalizeDir(input);
  const entries = await bd.listDir(dir);
  if (entries === null) throw bad(404, `网盘里没有这个目录：${dir}`);
  const out = { path: dir, found: false, serial: '', name: '', version: '', size: 0, icon: null, archives: [], warnings: [] };
  out.archives = entries.filter(e => !e.isdir && ARCHIVE_RE.test(e.name)).map(e => e.name);

  const dirs = await candidateDirs(entries);
  const find = (name, list = dirs) => {
    for (const d of list) {
      const hit = d.find(e => !e.isdir && lower(e.name) === name);
      if (hit) return { hit, dir: d };
    }
    return null;
  };

  const paramAt = find('param.json');
  if (paramAt) {
    try {
      if (paramAt.hit.size > MAX_PARAM) throw new Error('文件太大');
      Object.assign(out, parseParam(await bd.readSmallBytes(paramAt.hit.fs_id)), { found: true });
    } catch (e) {
      out.warnings.push(`param.json 读不出来：${e.message}`);
    }
  }
  const iconAt = (paramAt && find('icon0.png', [paramAt.dir])) || find('icon0.png');
  if (iconAt) {
    try {
      if (iconAt.hit.size > MAX_ICON) throw new Error('图标超过 4 MB');
      const buf = await bd.readSmallBytes(iconAt.hit.fs_id);
      if (!looksLikeImage(buf)) throw new Error('不是图片');
      out.icon = buf;
    } catch (e) {
      out.warnings.push(`icon0.png 读不出来：${e.message}`);
    }
  }
  out.size = await treeSize(dir);
  return out;
}

// ---------- 编号校验 ----------

// 返回大写的编号，不合格就抛错。except：这个程序自己的编号（更新、编辑时不和自己比）。
// src：这次要添加的目录，网盘清单里属于它自己的项（挪走之前就带着编号）不算重复
export function checkSerial(raw, { except = null, src = null } = {}) {
  const serial = String(raw || '').trim().toUpperCase();
  if (!serial) throw bad(400, '没读到编号（param.json 里没有 titleId）');
  if (!SERIAL_RE.test(serial)) throw bad(400, `编号「${serial}」不合格：要 4 个字母加 5 位数字，比如 PPSA93339`);
  if (serial === RESERVED) throw bad(400, `编号 ${RESERVED} 是盘游自己的桌面图标，不能用。请在工具里换个编号`);
  if (serial === except) return serial;
  const own = one('SELECT name FROM homebrew WHERE serial = ?', serial);
  if (own) throw bad(409, `编号 ${serial} 已经是自制程序「${own.name}」。${SAME_TOOL_HINT}`);
  const post = one(`SELECT title FROM posts WHERE UPPER(serial) = ? OR (share_serials IS NOT NULL AND ',' || UPPER(share_serials) || ',' LIKE ?)`, serial, `%,${serial},%`);
  if (post) throw bad(409, `编号 ${serial} 和游戏库里的「${post.title || serial}」重复。${SAME_TOOL_HINT}`);
  const base = (() => { try { return `${transferSource().dest_dir.replace(/\/+$/, '')}/${serial}`; } catch { return null; } })();
  const item = all('SELECT name, path FROM pan_items WHERE serial = ?', serial)
    .find(r => !(base && samePath(r.path, base)) && !(src && within(src, r.path)));
  if (item) throw bad(409, `编号 ${serial} 和网盘里的「${item.name}」重复。${SAME_TOOL_HINT}`);
  return serial;
}

// ---------- 记录 ----------

const hydrate = (r) => r && {
  serial: r.serial, name: r.name, version: r.version || '', description: r.description || '', size: Number(r.size) || 0,
  pan_dir: r.pan_dir, added_at: r.added_at, updated_at: r.updated_at, cover_uploaded: !!r.cover_uploaded,
  icon_url: r.icon_file ? `/api/homebrew/${r.serial}/icon?v=${r.icon_hash}` : '',
};

export const listHomebrew = () => all('SELECT * FROM homebrew ORDER BY added_at DESC, serial').map(hydrate);

const need = (serial) => {
  const row = one('SELECT * FROM homebrew WHERE serial = ?', String(serial || '').toUpperCase());
  if (!row) throw bad(404, '自制程序不存在');
  return row;
};

export function homebrewIcon(serial) {
  const row = need(serial);
  const file = row.icon_file && path.join(HOMEBREW_DIR, row.icon_file);
  if (!file || !fs.existsSync(file)) throw bad(404, '没有图标');
  return fs.readFileSync(file);
}

// 图标存在 state/homebrew/<编号>-<指纹>.img；返回要写进记录的字段
function saveIcon(serial, buf) {
  if (buf.length > MAX_ICON) throw bad(400, '图标超过 4 MB');
  if (!looksLikeImage(buf)) throw bad(400, '图标不是图片（支持 PNG、JPEG、WebP、GIF）');
  const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16);
  const file = `${serial}-${hash}.img`;
  fs.mkdirSync(HOMEBREW_DIR, { recursive: true });
  fs.writeFileSync(path.join(HOMEBREW_DIR, file), buf);
  return { icon_file: file, icon_hash: hash };
}

function dropIcon(file) {
  if (file) fs.rmSync(path.join(HOMEBREW_DIR, file), { force: true });
}

const iconBuffer = (b64) => {
  const buf = Buffer.from(String(b64), 'base64');
  if (!buf.length) throw bad(400, '图标是空的');
  return buf;
};

function cleanName(v) {
  const name = String(v ?? '').trim();
  if (!name) throw bad(400, '名字不能为空');
  if (name.length > 200) throw bad(400, '名字太长（最多 200 字）');
  return name;
}

function cleanDescription(v) {
  const text = String(v ?? '').trim();
  if (text.length > MAX_DESC) throw bad(400, `简介太长（最多 ${MAX_DESC} 字）`);
  return text;
}

// ---------- 网盘上的位置 ----------

// 和资源库里 library_dir 一样：启用的来源，没有就取第一个
function transferSource() {
  const src = listSources().find(s => s.enabled) || listSources()[0];
  if (!src?.dest_dir) throw bad(400, '还没有转存目录：请先在「设置」里添加来源并设置转存目录');
  return src;
}

const baseOf = (src, serial) => `${src.dest_dir.replace(/\/+$/, '')}/${serial}`;

// removeEmptyDirs 要的任务上下文，这里没有任务
const ctx = { signal: undefined, checkpoint: async () => {}, log: (m) => console.log(m), sleep };

// 目录挪走后，原来的上级目录在转存目录里面、而且已经空了就删掉：
// 留着的话，盘游会把这个空目录当成一款游戏
async function tidyParent(root, src) {
  const up = parentOf(src);
  if (!within(up, root) || samePath(up, root)) return;
  await removeEmptyDirs(ctx, up.slice(0, root.length), [up]);
}

async function mustMove(src, dst) {
  if (!(await bd.mv(src, dst))) throw bad(502, `网盘里移动失败：${src} → ${dst}`);
}

// 刚建的编号目录，后面失败了没放进东西，就删掉
async function rmIfEmpty(dir) {
  const left = await bd.listDir(dir);
  if (left && !left.length) await bd.rm([dir]);
}

const forgetDu = (p) => exec('DELETE FROM du_results WHERE path = ? OR path LIKE ?', p, p + '/%');

function changed(serial, action) {
  bus.emit('homebrew', { serial, action });
}

function refreshInventory(src) {
  syncPanInventory(src.id)?.catch?.(() => {});
}

// ---------- 添加 ----------

// input: { path, serial?, name?, version?, description?, icon_b64? }。serial、name、version、icon_b64 没给的用目录里读到的
export function addHomebrew(input) {
  return lock.run(async () => {
    const src = transferSource();
    const root = src.dest_dir.replace(/\/+$/, '');
    const from = normalizeDir(input?.path);
    if (within(root, from)) throw bad(400, '不能选转存目录本身或它的上级目录');
    const info = await inspect(from);
    // 目录里读得到 param.json 时以它为准：主机上装出来的就是这个编号
    const serial = checkSerial(info.found ? info.serial : input.serial, { src: from });
    const name = cleanName(input.name || info.name);
    const description = cleanDescription(input.description);
    const version = String(input.version ?? info.version ?? '').trim();
    const icon = input.icon_b64 ? iconBuffer(input.icon_b64) : info.icon;
    const iconFields = icon ? saveIcon(serial, icon) : { icon_file: null, icon_hash: null };

    const base = baseOf(src, serial);
    const target = `${base}/${FOLDER}`;
    try {
      await placeFolder(from, base, target, root);
    } catch (e) {
      dropIcon(iconFields.icon_file);
      throw e;
    }

    const at = nowIso();
    exec(`INSERT INTO homebrew (serial, name, version, description, icon_file, icon_hash, pan_dir, size, added_at, updated_at, cover_uploaded)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      serial, name, version, description, iconFields.icon_file, iconFields.icon_hash, target, info.size, at, at);
    forgetDu(from);
    changed(serial, 'add');
    refreshInventory(src);
    await uploadHomebrewCover(one('SELECT * FROM homebrew WHERE serial = ?', serial));
    return hydrate(one('SELECT * FROM homebrew WHERE serial = ?', serial));
  });
}

// 把 from 放到 target（<转存目录>/<编号>/@folder）。已经在 target 就不挪
async function placeFolder(from, base, target, root) {
  if (samePath(from, target)) return;
  const existing = await bd.listDir(base);
  if (samePath(from, base)) {
    // 编号目录自己就是要添加的目录：整个改名挪开，重建编号目录，再放进 @folder
    if (existing.some(e => lower(e.name) === FOLDER)) throw bad(409, `${base} 里已经有 ${FOLDER} 了，请直接选 ${target}`);
    const tmp = `${root}/.${baseName(base)}-${Date.now()}`;
    await mustMove(base, tmp);
    try {
      if (!(await bd.mkdir(base))) throw bad(502, `网盘里建不了目录 ${base}`);
      await mustMove(tmp, target);
    } catch (e) {
      await rmIfEmpty(base);
      await bd.mv(tmp, base);
      throw e;
    }
    return;
  }
  if (existing?.length) throw bad(409, `${base} 已经存在，不能再放一个编号相同的目录进去`);
  const made = existing === null;
  if (made && !(await bd.mkdir(base))) throw bad(502, `网盘里建不了目录 ${base}`);
  try {
    await mustMove(from, target);
  } catch (e) {
    if (made) await rmIfEmpty(base);
    throw e;
  }
  await tidyParent(root, from);
}

// ---------- 编辑 ----------

// patch: { name?, description?, icon_b64? }
export function editHomebrew(serial, patch) {
  return lock.run(async () => {
    const row = need(serial);
    const name = patch.name === undefined ? row.name : cleanName(patch.name);
    const description = patch.description === undefined ? row.description || '' : cleanDescription(patch.description);
    let iconFields = { icon_file: row.icon_file, icon_hash: row.icon_hash };
    let cover = row.cover_uploaded;
    if (patch.icon_b64) {
      iconFields = saveIcon(row.serial, iconBuffer(patch.icon_b64));
      if (iconFields.icon_hash !== row.icon_hash) cover = 0;
      if (iconFields.icon_file !== row.icon_file) dropIcon(row.icon_file);
    }
    exec('UPDATE homebrew SET name = ?, description = ?, icon_file = ?, icon_hash = ?, cover_uploaded = ?, updated_at = ? WHERE serial = ?',
      name, description, iconFields.icon_file, iconFields.icon_hash, cover, nowIso(), row.serial);
    changed(row.serial, 'edit');
    if (!cover) await uploadHomebrewCover(need(row.serial));
    return hydrate(need(row.serial));
  });
}

// ---------- 更新 ----------

// 工具重新生成了新版本：input 同 addHomebrew，编号必须和原来一样；替换掉 @folder 里的内容并重读资料
export function updateHomebrew(serial, input) {
  return lock.run(async () => {
    const row = need(serial);
    const src = transferSource();
    const root = src.dest_dir.replace(/\/+$/, '');
    const from = normalizeDir(input?.path);
    const base = parentOf(row.pan_dir);
    if (within(root, from)) throw bad(400, '不能选转存目录本身或它的上级目录');
    if (within(from, base) && !samePath(from, row.pan_dir)) throw bad(400, '请选新生成的目录，不能选这个程序自己的目录');
    const info = await inspect(from);
    const newSerial = checkSerial(info.found ? info.serial : input.serial, { except: row.serial });
    if (newSerial !== row.serial) {
      throw bad(400, `新目录的编号是 ${newSerial}，和原来的 ${row.serial} 不一样。编号变了就是另一个程序，请先添加新的，再删掉这个`);
    }
    const name = cleanName(input.name || info.name || row.name);
    const description = input.description === undefined ? row.description || '' : cleanDescription(input.description);
    const version = String(input.version ?? info.version ?? '').trim();
    const icon = input.icon_b64 ? iconBuffer(input.icon_b64) : info.icon;
    let iconFields = { icon_file: row.icon_file, icon_hash: row.icon_hash };
    let cover = row.cover_uploaded;
    if (icon) {
      iconFields = saveIcon(row.serial, icon);
      if (iconFields.icon_hash !== row.icon_hash) cover = 0;
    }

    let warning = null;
    if (!samePath(from, row.pan_dir)) {
      // 旧内容先改个名放在一边，新内容放进来之后再删：中途出错能放回去
      const aside = `${base}/@old-${Date.now()}`;
      const exists = (await bd.listDir(row.pan_dir)) !== null;
      if (exists) await mustMove(row.pan_dir, aside);
      else if (!(await bd.mkdir(base))) throw bad(502, `网盘里建不了目录 ${base}`);
      try {
        await mustMove(from, row.pan_dir);
      } catch (e) {
        if (exists) await bd.mv(aside, row.pan_dir);
        if (iconFields.icon_file !== row.icon_file) dropIcon(iconFields.icon_file);
        throw e;
      }
      const r = exists ? await bd.rm([aside]) : 'deleted';
      if (r === 'trashed') console.warn(`百度要求安全验证、不能直接删除，自制程序 ${row.serial} 的旧内容已移到 ${bd.TRASH_DIR}`);
      else if (!r) warning = `新内容已经放好了，但旧内容没删掉，还留在 ${aside}，请到网盘里手动删除`;
      forgetDu(row.pan_dir);
      forgetDu(from);
      await tidyParent(root, from);
    }
    if (iconFields.icon_file !== row.icon_file) dropIcon(row.icon_file);

    exec('UPDATE homebrew SET name = ?, version = ?, description = ?, icon_file = ?, icon_hash = ?, cover_uploaded = ?, size = ?, updated_at = ? WHERE serial = ?',
      name, version, description, iconFields.icon_file, iconFields.icon_hash, cover, info.size, nowIso(), row.serial);
    changed(row.serial, 'update');
    refreshInventory(src);
    if (!cover) await uploadHomebrewCover(need(row.serial));
    return { ...hydrate(need(row.serial)), warning };
  });
}

// ---------- 删除 ----------

// 删 <转存目录>/<编号>，和游戏退出网盘一样：进网盘回收站，被百度的安全验证拦下就移到 /盘游/待删除。网盘里只有这一份，删了转不回来
export function removeHomebrew(serial) {
  return lock.run(async () => {
    const row = need(serial);
    const up = parentOf(row.pan_dir);
    const target = lower(baseName(up)) === lower(row.serial) ? up : row.pan_dir;
    let result = 'gone';
    if ((await bd.listDir(target)) !== null) {
      result = await bd.rm([target]);
      if (!result) throw bad(502, `网盘里删不掉 ${target}，记录保留，请稍后再试`);
    }
    forgetDu(target);
    exec('DELETE FROM homebrew WHERE serial = ?', row.serial);
    dropIcon(row.icon_file);
    changed(row.serial, 'remove');
    const src = listSources().find(s => s.enabled) || listSources()[0];
    if (src) refreshInventory(src);
    return { ok: true, trashed: result === 'trashed' };
  });
}
