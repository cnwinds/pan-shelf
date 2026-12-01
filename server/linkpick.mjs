// 一个帖子常给出同一游戏的多个版本（exFAT / 文件夹 / ZSTD / fpkg，新旧版本号）。每种格式各收一个：
//   文件夹、fPKG、ZSTD、exFAT、未标注各取版本号最高的，同版本按页面顺序
// 转存时每种格式放进游戏编号目录下的格式子目录（@folder / @pkg / @zstd / @exfat / @other），盘游据此让你选装哪种格式
import { all, one, exec, tx } from './db.mjs';
import { getSettings } from './settings.mjs';

export const FORMAT_LABEL = { folder: '文件夹', zstd: 'ZSTD', exfat: 'exFAT', pkg: 'fPKG', unknown: '未标注' };
// 也是同一游戏几种格式的默认先后：盘游默认装排在前面的那种
export const FORMATS = ['folder', 'pkg', 'zstd', 'exfat', 'unknown'];
// 网盘里的格式子目录名，和盘游约定好，不能随意改
export const FORMAT_DIR = { folder: '@folder', pkg: '@pkg', zstd: '@zstd', exfat: '@exfat', unknown: '@other' };
export const formatOfDir = (name) => Object.keys(FORMAT_DIR).find(f => FORMAT_DIR[f] === String(name).toLowerCase()) || null;
export const isFormatDir = (name) => formatOfDir(name) !== null;
const EXTRA_RE = /补丁|dlc|金手指|存档|修改器|升级档|更新档|追加内容/i;

export function classify(remark = '') {
  const r = remark.toLowerCase();
  let format = 'unknown';
  if (r.includes('exfat')) format = 'exfat';
  else if (r.includes('zstd')) format = 'zstd';
  else if (/(^|[^a-z])f?pkg([^a-z]|$)/.test(r)) format = 'pkg';
  else if (r.includes('文件夹')) format = 'folder';
  const version = remark.match(/v?(\d{1,2}\.\d{2,3}(?:\.\d{2,3})?)/i)?.[1] || null;
  // 「4.xx」「8.xx+」是这份资源要求的最低固件
  const firmware = remark.match(/(\d{1,2})\.xx/i)?.[1] || null;
  // 「v01.012+DLC」是本体带 DLC；没有版本号、只写补丁 / DLC 的才是单独的附加内容
  return { format, version, firmware, extra: format === 'unknown' && !version && EXTRA_RE.test(remark) };
}

export const cmpVer = (a, b) => {
  if (!a || !b) return (a ? 1 : 0) - (b ? 1 : 0);
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
};

export const describe = (x) => FORMAT_LABEL[x.format] + (x.version ? ' ' + x.version : '');

// 返回与输入同序的数组：{ ...link, format, version, chosen, reason }
export function pickLinks(links) {
  const items = links.map((l, i) => ({ ...l, ...classify(l.remark), i }));
  if (!getSettings().transfer.pick_one) return items.map(x => ({ ...x, chosen: true, reason: null }));
  const best = new Map();
  for (const x of items) {
    if (x.extra) continue;
    const cur = best.get(x.format);
    if (!cur || cmpVer(x.version, cur.version) > 0) best.set(x.format, x);
  }
  return items.map(x => ({
    ...x,
    chosen: best.get(x.format) === x,
    reason: best.get(x.format) === x ? null
      : x.extra ? '补丁 / DLC，不收录'
        : `同帖已选用 ${describe(best.get(x.format))}`,
  }));
}

// 以前 PKG 一律不收；盘游能直接调主机的安装接口装 fPKG 之后按新规则重挑一遍：
// 该收的从自动跳过里捞回来改成「可入盘」，同帖有更高版本的改记新的跳过原因
export function admitPkgFormat() {
  const KEY = '_pkg_format_v1';
  const OLD_NOTE = '自动跳过：PKG 格式，不收录';
  if (one('SELECT value FROM settings WHERE key = ?', KEY)) return 0;
  let restored = 0;
  tx(() => {
    const posts = all(`SELECT DISTINCT source_id, post_id FROM links WHERE status = 'skipped' AND last_error = ?`, OLD_NOTE);
    for (const p of posts) {
      const links = all('SELECT surl, remark, status, last_error FROM links WHERE source_id = ? AND post_id = ? ORDER BY rowid', p.source_id, p.post_id)
        .map(l => ({ ...l, remark: l.remark ?? '' }));
      for (const l of pickLinks(links)) {
        if (l.status !== 'skipped' || l.last_error !== OLD_NOTE) continue;
        if (l.chosen) restored += exec(`UPDATE links SET status = 'available', last_error = NULL WHERE surl = ?`, l.surl).changes;
        else exec('UPDATE links SET last_error = ? WHERE surl = ?', '自动跳过：' + l.reason, l.surl);
      }
    }
    exec('INSERT INTO settings (key, value) VALUES (?, ?)', KEY, JSON.stringify({ at: new Date().toISOString(), restored }));
  });
  return restored;
}

// 旧版每帖只收一个版本：升级后按每种格式各收一个重新挑一遍，被自动跳过、现在该收的改回「可入盘」
export function repickMultiFormat() {
  const KEY = '_multi_format_v1';
  if (one('SELECT value FROM settings WHERE key = ?', KEY)) return 0;
  let n = 0;
  tx(() => {
    const posts = all(`SELECT DISTINCT source_id, post_id FROM links WHERE status = 'skipped' AND last_error LIKE '自动跳过：%'`);
    for (const p of posts) {
      const links = all('SELECT surl, remark, status, last_error FROM links WHERE source_id = ? AND post_id = ? ORDER BY rowid', p.source_id, p.post_id);
      if (links.some(l => l.remark === null)) continue;
      for (const l of pickLinks(links)) {
        if (l.chosen && l.status === 'skipped' && l.last_error?.startsWith('自动跳过：')) {
          n += exec(`UPDATE links SET status = 'available', last_error = NULL WHERE surl = ?`, l.surl).changes;
        }
      }
    }
    exec('INSERT INTO settings (key, value) VALUES (?, ?)', KEY, JSON.stringify({ at: new Date().toISOString(), restored: n }));
  });
  return n;
}

// 以前备注带 zstd 的链接落在「未标注」；改成独立格式后回填 format，并按新规则把该收的从自动跳过里捞回来
export function reclassifyZstdFormat() {
  const KEY = '_zstd_format_v1';
  if (one('SELECT value FROM settings WHERE key = ?', KEY)) return { updated: 0, restored: 0 };
  let updated = 0, restored = 0;
  tx(() => {
    for (const l of all(`SELECT surl, remark, format FROM links WHERE remark IS NOT NULL AND lower(remark) LIKE '%zstd%'`)) {
      const next = classify(l.remark).format;
      if (next !== 'zstd' || l.format === 'zstd') continue;
      updated += exec(`UPDATE links SET format = 'zstd' WHERE surl = ?`, l.surl).changes;
    }
    const posts = all(`SELECT DISTINCT source_id, post_id FROM links WHERE status = 'skipped' AND last_error LIKE '自动跳过：%'
      AND surl IN (SELECT surl FROM links WHERE format = 'zstd')`);
    for (const p of posts) {
      // 个别链接 remark 还没抓到时按空串分类，别整帖跳过，免得 zstd 那条捞不回来
      const links = all('SELECT surl, remark, status, last_error, format FROM links WHERE source_id = ? AND post_id = ? ORDER BY rowid', p.source_id, p.post_id)
        .map(l => ({ ...l, remark: l.remark ?? '' }));
      for (const l of pickLinks(links)) {
        if (l.chosen && l.status === 'skipped' && l.last_error?.startsWith('自动跳过：')) {
          restored += exec(`UPDATE links SET status = 'available', last_error = NULL WHERE surl = ?`, l.surl).changes;
        }
      }
    }
    exec('INSERT INTO settings (key, value) VALUES (?, ?)', KEY, JSON.stringify({ at: new Date().toISOString(), updated, restored }));
  });
  return { updated, restored };
}

export const pickSummary = (picked) => {
  const chosen = picked.filter(x => x.chosen);
  if (picked.length < 2 && chosen.length) return '';
  return chosen.length ? `选用 ${chosen.map(describe).join('、')}` : '没有可收录的版本';
};
