import fs from 'node:fs';
import { all, one, exec, tx } from './db.mjs';
import { getSettings, updateSettings, DEFAULTS } from './settings.mjs';
import { listSources, getSource, saveSource, deleteSource, ADAPTERS } from './sources.mjs';
import * as jobs from './jobs.mjs';
import { runPipeline, nextRuns } from './scheduler.mjs';
import { accountStatus, invalidateAccount, sitesStatus } from './health.mjs';
import { startLogin, cancelLogin, loginState, saveManualLogin } from './login.mjs';
import * as bd from './baidu.mjs';
import { toast, webhook } from './notify.mjs';
import { duChildren, measureDir } from './tasks/du.mjs';
import { resolveRemoval, resetLinks } from './tasks/remove.mjs';
import { serialsFromName } from './tasks/normalize.mjs';
import { pickLinks, isFormatDir, formatOfDir, FORMATS } from './linkpick.mjs';
import { linkFormat, formatStates } from './layout.mjs';
import { refreshPostMeta } from './site-meta.mjs';
import { enrichGameRow, ensureCoverFile, getCoverFile, detectImageMime, refreshStoreMeta, lookupCatalogBySerial, siteCoverUrl, postCoverFile } from './catalog.mjs';
import { bus } from './bus.mjs';
import { changeDestDir } from './destdir.mjs';
import { panInventorySets, syncPanInventory, refreshIfStale } from './pan-inventory.mjs';
import {
  allReviews, hasMatchableBad, shareMatches, ensureShareFiles, badReviewOfLink, serialsOf, reviewsOfSerials,
  gameReviewBrief, gameReviews, badGamesInPan, reviewStatus, syncReviews, refreshReviewsIfStale, editReview, removeReview,
} from './reviews.mjs';
import { libraryPublishStatus, publishLibrary } from './library-publish.mjs';
import { linkCheckStatus, checkLinks } from './link-check.mjs';
import { analyzeStatus, retryFailed, testLlm, plansOfLinks, recentPlans, queueReanalysis } from './analyze.mjs';
import { feedbackState, syncFeedback } from './feedback.mjs';
import { listHomebrew, inspect as inspectHomebrew, checkSerial, addHomebrew, editHomebrew, updateHomebrew, removeHomebrew, homebrewIcon } from './homebrew.mjs';

const bad = (code, msg) => Object.assign(new Error(msg), { statusCode: code });

// ---------- 统计 ----------
function sourceStats(sid) {
  const posts = Object.fromEntries(all('SELECT status, COUNT(*) n FROM posts WHERE source_id = ? GROUP BY status', sid).map(r => [r.status, r.n]));
  const links = Object.fromEntries(all('SELECT status, COUNT(*) n FROM links WHERE source_id = ? GROUP BY status', sid).map(r => [r.status, r.n]));
  const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
  const linkFailed = Object.entries(links).filter(([k]) => /^(err_|exc)/.test(k)).reduce((a, [, n]) => a + n, 0);
  const gamesIn = (w) => one(`SELECT COUNT(*) n FROM posts p WHERE p.source_id = ? AND ${w}`, sid).n;
  return {
    posts: { total: sum(posts), pending: posts.pending_detail || 0, done: (posts.links_done || 0) + (posts.no_link || 0), no_link: posts.no_link || 0, failed: posts.failed || 0 },
    links: { total: sum(links), pending: links.pending || 0, available: links.available || 0, saved: links.saved || 0, exists: links.exists || 0, invalid: links.invalid || 0, skipped: links.skipped || 0, failed: linkFailed },
    games: { in_pan: gamesIn(VIEWS.transferred), available: gamesIn(VIEWS.available), with_links: posts.links_done || 0 },
  };
}

// ---------- 游戏库视图 ----------
const IN_PAN_SQL = `(
  EXISTS (SELECT 1 FROM links l WHERE l.source_id = p.source_id AND l.post_id = p.post_id AND l.status IN ('saved','exists'))
  OR EXISTS (SELECT 1 FROM pan_items i WHERE i.source_id = p.source_id AND (
    i.serial = UPPER(p.serial)
    OR (p.share_serials IS NOT NULL AND ',' || UPPER(p.share_serials) || ',' LIKE '%,' || i.serial || ',%')
    OR (p.concept_id > 0 AND i.concept_id = p.concept_id)))
)`;

const VIEWS = {
  all: '1 = 1',
  pending_detail: `p.status = 'pending_detail'`,
  detail_failed: `p.status = 'failed'`,
  no_link: `p.status = 'no_link'`,
  pending_transfer: `EXISTS (SELECT 1 FROM links l WHERE l.source_id = p.source_id AND l.post_id = p.post_id AND l.status = 'pending')`,
  transferred: IN_PAN_SQL,
  available: `EXISTS (SELECT 1 FROM links l WHERE l.source_id = p.source_id AND l.post_id = p.post_id AND l.status = 'available')
              AND NOT ${IN_PAN_SQL}
              AND NOT EXISTS (SELECT 1 FROM links l WHERE l.source_id = p.source_id AND l.post_id = p.post_id AND l.status = 'pending')`,
  transfer_failed: `EXISTS (SELECT 1 FROM links l WHERE l.source_id = p.source_id AND l.post_id = p.post_id AND (l.status LIKE 'err\\_%' ESCAPE '\\' OR l.status = 'exc'))`,
  invalid: `EXISTS (SELECT 1 FROM links l WHERE l.source_id = p.source_id AND l.post_id = p.post_id AND l.status = 'invalid')`,
  skipped: `EXISTS (SELECT 1 FROM links l WHERE l.source_id = p.source_id AND l.post_id = p.post_id AND l.status = 'skipped')`,
  reviewed: reviewedSql,
};

// 盘游评过的游戏：编号或分享里的编号和评价对得上
function reviewedSql() {
  const titles = [...new Set(allReviews().map(r => r.title_id).filter(t => /^[A-Z0-9]+$/.test(t || '')))];
  if (!titles.length) return '0 = 1';
  const list = titles.map(t => `'${t}'`).join(',');
  return `(UPPER(p.serial) IN (${list}) OR EXISTS (SELECT 1 FROM json_each('["' || REPLACE(UPPER(COALESCE(p.share_serials, '')), ',', '","') || '"]') j WHERE j.value IN (${list})))`;
}

function gamesQuery(q) {
  const view = VIEWS[q.view] || VIEWS.all;
  const where = [typeof view === 'function' ? view() : view], args = [];
  if (q.source_id) { where.push('p.source_id = ?'); args.push(q.source_id); }
  if (q.q) {
    // 空格分隔的多个关键词都要命中（「霍格沃茨 遗」「hogwarts」「PPSA01593」都能找到）
    for (const kw of String(q.q).trim().split(/\s+/).slice(0, 5)) {
      where.push(`(p.title LIKE ? OR p.custom_name LIKE ? OR p.post_id = ? OR p.serial LIKE ? OR EXISTS (SELECT 1 FROM store_meta sm WHERE sm.concept_id = p.concept_id AND sm.name LIKE ?) OR EXISTS (SELECT 1 FROM links l WHERE l.source_id = p.source_id AND l.post_id = p.post_id AND l.surl LIKE ?))`);
      args.push(`%${kw}%`, `%${kw}%`, kw, `%${kw.replace(/[-_\s]/g, '')}%`, `%${kw}%`, `%${kw}%`);
    }
  }
  if (q.cn === '1') where.push('EXISTS (SELECT 1 FROM store_meta sm WHERE sm.concept_id = p.concept_id AND (sm.has_cn_sub = 1 OR sm.has_cn_voice = 1))');
  if (q.multi === '1') where.push('EXISTS (SELECT 1 FROM store_meta sm WHERE sm.concept_id = p.concept_id AND sm.players >= 2)');
  return { w: where.join(' AND '), args };
}

// 评分人数少于这个数的游戏，评分排序时排在有足够评分的游戏后面
const MIN_RATINGS = 20;
const SM = (col) => `(SELECT sm.${col} FROM store_meta sm WHERE sm.concept_id = p.concept_id)`;

function buildPanInventory(source_id) {
  const bySerial = new Map();
  const byConcept = new Map();
  let present = { serials: new Set(), concepts: new Set() };
  try {
    const src = source_id ? getSource(source_id) : listSources()[0];
    if (!src?.dest_dir) return { bySerial, byConcept, present };
    present = panInventorySets(src.id);
    // 游戏目录按格式分了子目录时，详情里统计的是各格式子目录；比整个目录的结果新就用子目录合计
    const root = src.dest_dir.replace(/\/+$/, '');
    const tops = new Map(all('SELECT name, size, scanned_at FROM du_results WHERE parent IN (?, ?)', src.dest_dir, root).map(r => [r.name, r]));
    for (const r of all('SELECT parent, size, scanned_at FROM du_results WHERE parent LIKE ?', root + '/%')) {
      const name = r.parent.slice(root.length + 1);
      if (!name || name.includes('/')) continue;
      const top = tops.get(name);
      // 没有顶层行的 @exfat/@folder 是孤儿缓存，不能当成还在网盘
      if (!top) continue;
      const kids = top.kids || { size: 0, scanned_at: '' };
      kids.size += Number(r.size) || 0;
      if (r.scanned_at > kids.scanned_at) kids.scanned_at = r.scanned_at;
      tops.set(name, { ...top, kids });
    }
    const rows = [...tops.values()].map(r => r.kids && (r.size == null || r.kids.scanned_at > r.scanned_at) ? { name: r.name, size: r.kids.size } : r);
    for (const r of rows) {
      const serials = serialsFromName(r.name);
      if (serials.size === 1) {
        const s = [...serials][0].toUpperCase();
        const sz = Number(r.size) || 0;
        bySerial.set(s, (bySerial.get(s) || 0) + sz);
        const cat = lookupCatalogBySerial(s);
        if (cat?.conceptId) {
          byConcept.set(Number(cat.conceptId), {
            serial: s,
            size: (byConcept.get(Number(cat.conceptId))?.size || 0) + sz,
          });
        }
      }
    }
  } catch {}
  return { bySerial, byConcept, present };
}

// 网盘清单里有这个游戏（按编号、分享里的编号或 PS Store 商品 ID）
function inPanInventory(post, enrichedSerial, inv) {
  const { serials, concepts } = inv?.present || {};
  if (!serials) return false;
  const wanted = [enrichedSerial, post?.serial, ...String(post?.share_serials || '').split(',')].map(s => String(s || '').trim().toUpperCase()).filter(Boolean);
  if (wanted.some(s => serials.has(s))) return true;
  const cid = Number(post?.concept_id || 0);
  return cid > 0 && concepts.has(cid);
}

function matchPanSize(post, enrichedSerial, inv) {
  if (!inv) return null;
  const s = (enrichedSerial || post?.serial || '').toUpperCase();
  if (s && inv.bySerial.has(s)) return inv.bySerial.get(s);
  if (post?.share_serials) {
    for (const ss of String(post.share_serials).split(',')) {
      const clean = ss.trim().toUpperCase();
      if (clean && inv.bySerial.has(clean)) return inv.bySerial.get(clean);
    }
  }
  const cid = Number(post?.concept_id || 0);
  if (cid > 0 && inv.byConcept.has(cid)) {
    return inv.byConcept.get(cid).size;
  }
  return null;
}

const panListCache = new Map(); // dir -> { at, entries }
async function listPanDirCached(dir) {
  const c = panListCache.get(dir);
  if (c && Date.now() - c.at < 60_000) return c.entries;
  const entries = await bd.listDir(dir);
  panListCache.set(dir, { at: Date.now(), entries });
  return entries;
}

// 游戏在网盘里的实际位置：转存目录的顶层项里，名称含游戏编号（规整后就是编号目录）或等于转存时分享里的名字
async function findPanItems(src, row, serial, links) {
  const savedNames = new Set(links.flatMap(l => { try { return JSON.parse(l.saved_names || '[]'); } catch { return []; } }));
  const serials = new Set([serial, row.serial, ...String(row.share_serials || '').split(',')].map(s => String(s || '').trim().toUpperCase()).filter(Boolean));
  const join = (name) => `${src.dest_dir.replace(/\/+$/, '')}/${name}`;
  let entries = null;
  try { entries = await listPanDirCached(src.dest_dir); } catch {}
  const found = (entries || [])
    .filter(e => savedNames.has(e.name) || [...serialsFromName(e.name)].some(s => serials.has(String(s).toUpperCase())))
    .map(e => ({ path: e.path || join(e.name), name: e.name, isdir: e.isdir, size: e.size }));
  if (!found.length) return [...savedNames].map(name => ({ path: join(name), name, isdir: null, size: null }));
  // 游戏目录里按格式分了子目录的，一种格式列一项，方便看各占多大、单独退出
  const out = [];
  for (const it of found) {
    let kids = null;
    if (it.isdir) try { kids = await listPanDirCached(it.path); } catch {}
    if (!kids?.some(k => k.isdir && isFormatDir(k.name))) { out.push(it); continue; }
    for (const k of kids) {
      out.push({ path: k.path || `${it.path}/${k.name}`, name: `${it.name}/${k.name}`, isdir: k.isdir, size: k.isdir ? null : k.size, format: k.isdir ? formatOfDir(k.name) : null });
    }
  }
  return out;
}

// 目录大小取用量扫描的结果，没扫过的为 null，由 /api/games/pan-size 按需统计；
// 统计之后又转存过（补丁可能存进同一个编号目录）的结果作废
function panFolders(items, links) {
  const lastTransfer = links.map(l => l.transferred_at || '').sort().pop() || '';
  return items.map(it => {
    if (it.isdir === false) return { ...it, files: 1, scanned_at: null };
    const row = one('SELECT size, files, scanned_at FROM du_results WHERE path = ?', it.path);
    const du = row && row.scanned_at >= lastTransfer ? row : null;
    return { ...it, size: du ? du.size : null, files: du ? du.files : null, scanned_at: du?.scanned_at || null };
  });
}

const DETAIL_LINK_SQL = 'SELECT surl, pwd, status, attempts, last_error, dest_dir, transferred_at, remark, format, saved_names, files_at, allow_bad, share_size FROM links WHERE source_id = ? AND post_id = ? ORDER BY rowid';

async function gameDetail(source_id, row, enriched) {
  const links = all(DETAIL_LINK_SQL, source_id, String(row.post_id));
  const inv = buildPanInventory(source_id);
  const pan_size = matchPanSize(row, enriched.serial, inv);
  const pan_state = computePanState(row, links, pan_size !== null || inPanInventory(row, enriched.serial, inv));
  const src = getSource(source_id);
  const pan_folders = pan_state === 'in_pan' && src?.dest_dir ? panFolders(await findPanItems(src, row, enriched.serial, links), links) : [];
  const pan_paths = pan_folders.map(f => f.path);
  const reviews = gameReviews(row, enriched.serial, links);
  return { ...enriched, pan_state, pan_size, pan_paths, pan_folders, links, formats: formatStates(links), reviews: reviews.items, reviews_checked: reviews.checked,
    plans: plansOfLinks(links.map(l => l.surl)) };
}

// 游戏库里已入盘却还不知道大小的游戏，后台逐个统计网盘目录大小；每统计完一个推送 pan_inventory 让页面刷新。
// 统计不出来的（目录名里没有编号等）隔一段时间才再试
const SIZE_RETRY_MS = 30 * 60_000;
const sizeQueue = new Map();
const sizeTried = new Map();
let sizeRunning = false;
function queuePanSize(source_id, post_id) {
  const key = `${source_id}/${post_id}`;
  if (sizeQueue.has(key) || Date.now() - (sizeTried.get(key) || 0) < SIZE_RETRY_MS) return;
  sizeTried.set(key, Date.now());
  sizeQueue.set(key, { source_id, post_id });
  if (!sizeRunning) drainPanSize();
}
async function drainPanSize() {
  sizeRunning = true;
  try {
    for (const [key, { source_id, post_id }] of sizeQueue) {
      sizeQueue.delete(key);
      try {
        const src = getSource(source_id);
        const row = one('SELECT * FROM posts WHERE source_id = ? AND post_id = ?', source_id, post_id);
        if (!src?.dest_dir || !row) continue;
        const links = all(DETAIL_LINK_SQL, source_id, post_id);
        const folders = panFolders(await findPanItems(src, row, enrichGameRow(row).serial, links), links);
        const todo = folders.filter(f => f.isdir && f.size == null);
        for (const f of todo) await measureDir(f.path);
        if (todo.length) bus.emit('pan_inventory', { source_id, sized: post_id });
      } catch (e) { console.warn(`统计游戏 ${post_id} 的网盘大小失败：${e.message}`); }
    }
  } finally { sizeRunning = false; }
}

function computePanState(post, links, hasPanDir = false) {
  if (hasPanDir || links.some(l => l.status === 'saved' || l.status === 'exists')) return 'in_pan';
  if (links.some(l => l.status === 'pending')) return 'queued';
  if (links.some(l => l.status === 'available')) return 'available';
  if (links.some(l => l.status === 'bad')) return 'bad';
  if (post.status === 'pending_detail') return 'pending_detail';
  if (post.status === 'failed' || links.some(l => l.status.startsWith('err_') || l.status === 'exc')) return 'failed';
  return 'no_link';
}

// 没入盘的游戏在格子上显示分享多大：按文件夹、fPKG、ZSTD、exFAT、未标注的顺序取第一种列过分享的链接，和盘游默认打开的格式一致
const SIZE_ORDER = FORMATS;
function shareSize(links) {
  const usable = links.filter(l => l.status !== 'skipped' && l.status !== 'invalid' && Number(l.share_size) > 0);
  const ranked = usable.sort((a, b) => {
    const rank = (l) => { const i = SIZE_ORDER.indexOf(linkFormat(l)); return i < 0 ? SIZE_ORDER.length : i; };
    return rank(a) - rank(b);
  });
  return ranked.length ? Number(ranked[0].share_size) : null;
}

function listGames(q) {
  const size = Math.min(Number(q.size) || 120, 2000);
  const page = Math.max(Number(q.page) || 1, 1);
  const { w, args } = gamesQuery(q);
  const order = {
    newest: 'CAST(p.post_id AS INTEGER) DESC',
    updated: 'COALESCE(p.crawled_at, p.discovered_at) DESC',
    title: "COALESCE(NULLIF(p.custom_name, ''), p.title)",
    rating: `CASE WHEN ${SM('rating_count')} >= ${MIN_RATINGS} THEN 0 WHEN ${SM('rating')} IS NOT NULL THEN 1 ELSE 2 END ASC,
      ${SM('rating')} DESC, ${SM('rating_count')} DESC, CAST(p.post_id AS INTEGER) DESC`,
    release: `CASE WHEN COALESCE(${SM('release_date')}, '') = '' THEN 1 ELSE 0 END ASC, ${SM('release_date')} DESC, CAST(p.post_id AS INTEGER) DESC`,
    pan_first: `CASE
      WHEN ${IN_PAN_SQL} THEN 0
      WHEN EXISTS (SELECT 1 FROM links l WHERE l.source_id = p.source_id AND l.post_id = p.post_id AND l.status = 'pending') THEN 1
      ELSE 2
    END ASC, CAST(p.post_id AS INTEGER) DESC`,
  }[q.sort] || 'CAST(p.post_id AS INTEGER) DESC';
  const rows = all(`SELECT p.* FROM posts p WHERE ${w} ORDER BY ${order} LIMIT ? OFFSET ?`, ...args, size, (page - 1) * size);
  const total = one(`SELECT COUNT(*) n FROM posts p WHERE ${w}`, ...args).n;
  const linkStmt = 'SELECT surl, pwd, status, attempts, last_error, dest_dir, transferred_at, remark, format, share_size FROM links WHERE source_id = ? AND post_id = ? ORDER BY rowid';

  const conceptIds = [...new Set(rows.map(r => Number(r.concept_id || 0)).filter(c => c > 0))];
  const storeMetaMap = new Map();
  if (conceptIds.length) {
    const ph = conceptIds.map(() => '?').join(',');
    for (const sm of all(`SELECT * FROM store_meta WHERE concept_id IN (${ph})`, ...conceptIds)) {
      storeMetaMap.set(Number(sm.concept_id), sm);
    }
  }
  const inv = buildPanInventory(q.source_id);
  const linksOf = new Map(rows.map(r => [r, all(linkStmt, r.source_id, r.post_id)]));
  const matches = shareMatches([...linksOf.values()].flat().map(l => l.surl));

  return {
    total,
    page,
    size,
    rows: rows.map(r => {
      const links = linksOf.get(r);
      const enriched = enrichGameRow(r, storeMetaMap);
      const pan_size = matchPanSize(r, enriched.serial, inv);
      const pan_state = computePanState(r, links, pan_size !== null || inPanInventory(r, enriched.serial, inv));
      if (pan_state === 'in_pan' && pan_size === null) queuePanSize(r.source_id, String(r.post_id));
      return { ...enriched, pan_state, pan_size, share_size: shareSize(links), links, formats: formatStates(links), review: gameReviewBrief(r, enriched.serial, links, matches) };
    }),
  };
}

function facets({ source_id, q, cn, multi }) {
  const out = {};
  for (const v of Object.keys(VIEWS)) {
    const { w, args } = gamesQuery({ view: v, source_id, q, cn, multi });
    out[v] = one(`SELECT COUNT(*) n FROM posts p WHERE ${w}`, ...args).n;
  }
  return out;
}

// 按游戏选择时不包含已跳过的链接（多版本里没选中的那些），按链接选择时照单全收
function selectedSurls(body, { withSkipped = false } = {}) {
  if (body.surls?.length) return body.surls;
  if (body.post_ids?.length) {
    const sql = `SELECT surl FROM links WHERE source_id = ? AND post_id = ?${withSkipped ? '' : ` AND status <> 'skipped'`}`;
    return body.post_ids.flatMap(pid => all(sql, body.source_id, String(pid)).map(r => r.surl));
  }
  return [];
}

// 加入网盘时会转存的链接：有「可入盘」的用它们，否则（还没入盘时）从没失效的链接里按优选规则挑。
// formats 给了时只要这些格式（folder / pkg / zstd / exfat / unknown），不给是全部格式
function linksToAdd(source_id, id, formats = null) {
  const want = (l) => !formats || formats.includes(linkFormat(l));
  const available = all(`SELECT surl, format, remark FROM links WHERE source_id = ? AND post_id = ? AND status = 'available'`, source_id, id).filter(want);
  if (available.length) return available.map(l => l.surl);
  const existing = all(`SELECT surl, pwd, remark, format, status FROM links WHERE source_id = ? AND post_id = ? ORDER BY rowid`, source_id, id);
  const busy = new Set(existing.filter(l => ['saved', 'exists', 'pending'].includes(l.status)).map(linkFormat));
  const candidates = existing.filter(l => l.status !== 'invalid' && !busy.has(linkFormat(l)));
  if (!candidates.length) return [];
  const picked = candidates.some(l => l.remark === null) ? candidates.map(l => ({ ...l, chosen: true })) : pickLinks(candidates);
  return picked.filter(l => l.chosen && want(l)).map(l => l.surl);
}

// 编号对得上某条「不能玩」评价的游戏，先列出要转存的分享核对 md5（就几次请求），这样能当场提醒
async function checkSharesBeforeAdd(source_id, ids) {
  if (!hasMatchableBad()) return;
  for (const id of ids) {
    const post = one('SELECT serial, share_serials FROM posts WHERE source_id = ? AND post_id = ?', source_id, id);
    if (!reviewsOfSerials(serialsOf(post)).some(r => !r.playable)) continue;
    for (const surl of linksToAdd(source_id, id)) {
      const link = one('SELECT surl, pwd, files_at FROM links WHERE surl = ?', surl);
      if (link) await ensureShareFiles(link);
    }
  }
}

async function addToPan(body) {
  const { source_id } = body;
  const ids = (body.post_ids || []).map(String);
  if (!ids.length) throw bad(400, '请选择要加入网盘的游戏');
  await checkSharesBeforeAdd(source_id, ids);
  let n = 0, games = 0;
  const blocked = [];
  const formats = Array.isArray(body.formats) && body.formats.length ? body.formats : null;
  tx(() => ids.forEach(id => {
    const surls = linksToAdd(source_id, id, formats);
    const bads = new Map(surls.map(s => [s, badReviewOfLink(s)]).filter(([, r]) => r));
    // 有别的版本能转就只转它们；全是标记过不能玩的，不加并告诉界面，你确认后带 force 再来
    const use = body.force || bads.size === surls.length ? surls : surls.filter(s => !bads.has(s));
    if (!body.force && use.length && use.every(s => bads.has(s))) {
      const post = one('SELECT title, custom_name FROM posts WHERE source_id = ? AND post_id = ?', source_id, id);
      const r = bads.get(use[0]);
      blocked.push({ post_id: id, title: post?.custom_name || post?.title || id, review: { playable: r.playable, note: r.note, firmware: r.firmware, at: r.at, device: r.device, name: r.name } });
      use.forEach(s => exec(`UPDATE links SET status = 'bad' WHERE surl = ? AND status = 'available'`, s));
      return;
    }
    let c = 0;
    for (const s of use) {
      c += exec(`UPDATE links SET status = 'pending', last_error = NULL, allow_bad = ? WHERE source_id = ? AND post_id = ? AND surl = ?`,
        bads.has(s) ? 1 : 0, source_id, id, s).changes;
    }
    n += c;
    if (c) games++;
  }));
  if (!n && !blocked.length) throw bad(400, '所选游戏没有可加入的链接（可能已在网盘里、还没采集到链接，或链接已失效）');
  return { queued: n, games, blocked, job: n ? jobs.enqueue('transfer', { source_id, trigger: 'manual' }) : null };
}

async function gameAction(body) {
  const { action, source_id } = body;
  if (!getSource(source_id)) throw bad(400, '需要指定来源');
  switch (action) {
    case 'recrawl': {
      const ids = (body.post_ids || []).map(String);
      if (!ids.length) throw bad(400, '请选择要重新采集的游戏');
      tx(() => ids.forEach(id => exec(`UPDATE posts SET status = 'pending_detail', fail_count = 0, last_error = NULL WHERE source_id = ? AND post_id = ?`, source_id, id)));
      return { job: jobs.enqueue('crawl', { source_id, params: { post_ids: ids }, dedupe: false }) };
    }
    case 'transfer': {
      const surls = selectedSurls(body);
      if (!surls.length) throw bad(400, '所选游戏没有百度盘链接');
      if (body.force) tx(() => surls.forEach(s => exec('UPDATE links SET allow_bad = 1 WHERE surl = ?', s)));
      return { job: jobs.enqueue('transfer', { source_id, params: { surls }, dedupe: false }) };
    }
    // 加入网盘：把所选游戏的「可入盘」链接排进转存队列（已在盘里的不重复转存）
    case 'add': return addToPan(body);
    case 'cancel_transfer': {
      const ids = (body.post_ids || []).map(String);
      if (!ids.length) throw bad(400, '请选择要取消排队的游戏');
      let n = 0;
      tx(() => ids.forEach(id => {
        n += exec(`UPDATE links SET status = 'available', last_error = NULL, allow_bad = 0 WHERE source_id = ? AND post_id = ? AND status = 'pending'`, source_id, id).changes;
      }));
      return { cancelled: n };
    }
    case 'retry_failed': {
      const n = exec(`UPDATE links SET status = 'pending' WHERE source_id = ? AND (status LIKE 'err\\_%' ESCAPE '\\' OR status = 'exc')`, source_id).changes;
      const m = exec(`UPDATE posts SET status = 'pending_detail', fail_count = 0 WHERE source_id = ? AND status = 'failed'`, source_id).changes;
      return { reset_links: n, reset_posts: m, job: n ? jobs.enqueue('transfer', { source_id }) : null };
    }
    case 'skip':
    case 'unskip': {
      const surls = selectedSurls(body, { withSkipped: action === 'unskip' });
      const [from, to] = action === 'skip'
        ? [`status IN ('pending', 'available', 'bad') OR status LIKE 'err\\_%' ESCAPE '\\' OR status = 'exc'`, 'skipped']
        : [`status = 'skipped'`, getSettings().transfer.auto ? 'pending' : 'available'];
      let n = 0;
      tx(() => surls.forEach(s => { n += exec(`UPDATE links SET status = ?, last_error = NULL WHERE surl = ? AND (${from})`, to, s).changes; }));
      return { changed: n };
    }
    default: throw bad(400, '未知操作');
  }
}

export default async function routes(app) {
  // ---------- 实时推送 ----------
  app.get('/api/stream', (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write('retry: 3000\n\n');
    const send = (type) => (data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data ?? {})}\n\n`);
    const types = ['job', 'progress', 'log', 'event', 'site', 'login', 'settings', 'account-changed', 'schedule', 'meta', 'pan_inventory', 'reviews', 'homebrew'];
    const handlers = types.map(t => [t, send(t)]);
    handlers.forEach(([t, h]) => bus.on(t, h));
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.raw.on('close', () => { clearInterval(ping); handlers.forEach(([t, h]) => bus.off(t, h)); });
  });

  // ---------- 总览 ----------
  app.get('/api/overview', async () => {
    const sources = listSources().map(s => ({ ...s, stats: sourceStats(s.id) }));
    const lastDone = Object.fromEntries(['crawl', 'transfer'].map(t => {
      const r = one(`SELECT id, source_id, finished_at, status, summary FROM jobs WHERE type = ? AND status = 'done' ORDER BY id DESC LIMIT 1`, t);
      return [t, r ? { ...r, summary: r.summary ? JSON.parse(r.summary) : null } : null];
    }));
    return {
      sources,
      active_jobs: jobs.activeJobs(),
      sites: sitesStatus(),
      next_runs: nextRuns(),
      schedule_enabled: getSettings().schedule.enabled,
      unread_events: one('SELECT COUNT(*) n FROM events WHERE read = 0').n,
      recent_events: all('SELECT * FROM events ORDER BY id DESC LIMIT 8'),
      last_done: lastDone,
    };
  });

  // ---------- 来源 ----------
  app.get('/api/adapters', async () => Object.entries(ADAPTERS).map(([id, a]) => ({ id, label: a.label })));
  app.get('/api/sources', async () => listSources().map(s => ({ ...s, stats: sourceStats(s.id) })));
  app.post('/api/sources', async (req) => saveSource(req.body, { isNew: true }));
  app.put('/api/sources/:id', async (req) => saveSource({ ...req.body, id: req.params.id }, { isNew: false }));
  app.post('/api/sources/:id/dest-dir', async (req) => {
    const { dest_dir, move = true } = req.body || {};
    const r = await changeDestDir(req.params.id, dest_dir, { move: !!move });
    syncPanInventory(req.params.id);
    return r;
  });
  app.delete('/api/sources/:id', async (req) => {
    if (one(`SELECT id FROM jobs WHERE source_id = ? AND status IN ('queued','running','paused')`, req.params.id)) throw bad(409, '该来源还有进行中的任务');
    deleteSource(req.params.id);
    return { ok: true };
  });

  // ---------- 游戏库 ----------
  app.get('/api/games', async (req) => {
    refreshIfStale(req.query.source_id || listSources()[0]?.id);
    refreshReviewsIfStale();
    return listGames(req.query);
  });
  // 打开详情时核对：把这个游戏的分享列一遍（分享内容不会变，列过的不再列），看是不是评过的那份
  app.post('/api/games/check-reviews', async (req) => {
    const { source_id, post_id } = req.body || {};
    const row = one('SELECT * FROM posts WHERE source_id = ? AND post_id = ?', source_id, String(post_id || ''));
    if (!row) throw bad(404, '游戏不存在');
    const links = all(DETAIL_LINK_SQL, source_id, String(post_id));
    const errors = [];
    for (const l of links.filter(l => l.status !== 'invalid' && !l.files_at)) {
      const e = await ensureShareFiles(l);
      if (e) errors.push(`${l.surl}：${e}`);
    }
    const r = gameReviews(row, enrichGameRow(row).serial, links);
    return { reviews: r.items, reviews_checked: r.checked, errors };
  });

  // ---------- 盘游评价 ----------
  app.get('/api/reviews', async () => reviewStatus());
  app.post('/api/reviews/sync', async () => { await syncReviews(); return reviewStatus(); });
  app.post('/api/reviews/edit', async (req) => {
    const { fingerprint, playable, note } = req.body || {};
    if (!fingerprint) throw bad(400, '缺少评价');
    await editReview(String(fingerprint), { playable: playable !== false, note });
    return { ok: true };
  });
  app.post('/api/reviews/remove', async (req) => {
    if (!req.body?.fingerprint) throw bad(400, '缺少评价');
    await removeReview(String(req.body.fingerprint));
    return { ok: true };
  });
  // ---------- 盘游资源库 ----------
  const panplayLibrary = () => ({ publish: libraryPublishStatus(), links: linkCheckStatus(), plans: analyzeStatus(), feedback: feedbackState });
  app.get('/api/panplay-library', async () => panplayLibrary());
  app.post('/api/panplay-library/analyze', async () => { retryFailed(); syncFeedback(); return panplayLibrary(); });
  app.get('/api/panplay-library/plans', async (req) => ({ plans: recentPlans(Math.min(Number(req.query.limit) || 30, 200)) }));
  app.post('/api/panplay-library/reanalyze', async (req) => {
    if (!req.body?.surl) throw bad(400, '缺少链接');
    queueReanalysis(String(req.body.surl));
    return { ok: true };
  });
  app.post('/api/llm/test', async () => {
    try {
      return { ok: await testLlm() };
    } catch (e) {
      throw bad(400, e.message);
    }
  });
  app.post('/api/panplay-library/publish', async () => { await publishLibrary({ force: true }); return panplayLibrary(); });
  app.post('/api/panplay-library/check-links', async () => { checkLinks(); return panplayLibrary(); });
  app.get('/api/reviews/in-pan-bad', async (req) => {
    const src = req.query.source_id ? getSource(req.query.source_id) : listSources()[0];
    if (!src) throw bad(400, '需要指定来源');
    return { games: await badGamesInPan(src.id) };
  });
  app.get('/api/games/detail', async (req) => {
    const { source_id, post_id } = req.query || {};
    if (!source_id || !post_id) throw bad(400, '缺少参数');
    const row = one('SELECT * FROM posts WHERE source_id = ? AND post_id = ?', source_id, String(post_id));
    if (!row) throw bad(404, '游戏不存在');
    let enriched = enrichGameRow(row);
    if (enriched.concept_id > 0 && enriched.meta_state === 'pending') {
      // 超时就先返回，资料下载完成后会推送 meta 事件让抽屉刷新
      const fetching = ensureCoverFile(enriched.concept_id, { priority: true }).catch(() => null);
      await Promise.race([fetching, new Promise(r => setTimeout(r, 6000))]);
      enriched = enrichGameRow(row);
    }
    return { game: await gameDetail(source_id, row, enriched) };
  });
  // 详情里统计游戏在网盘里的文件夹大小（递归列目录），force 时忽略已有的扫描结果重新统计
  app.post('/api/games/pan-size', async (req) => {
    const { source_id, post_id, force = false } = req.body || {};
    const row = one('SELECT * FROM posts WHERE source_id = ? AND post_id = ?', source_id, String(post_id || ''));
    if (!row) throw bad(404, '游戏不存在');
    const src = getSource(source_id);
    if (!src?.dest_dir) throw bad(400, '来源没有设置转存目录');
    const links = all(DETAIL_LINK_SQL, source_id, String(post_id));
    const folders = panFolders(await findPanItems(src, row, enrichGameRow(row).serial, links), links);
    await Promise.all(folders.filter(f => f.isdir && (force || f.size == null)).map(f => measureDir(f.path)));
    return { folders: panFolders(folders, links) };
  });
  app.get('/api/games/facets', async (req) => facets(req.query));
  app.post('/api/games/actions', async (req) => gameAction(req.body));
  app.post('/api/games/rename', async (req) => {
    const { source_id, post_id, name = '' } = req.body || {};
    if (!getSource(source_id)) throw bad(400, '需要指定来源');
    if (!post_id) throw bad(400, '需要指定游戏');
    const clean = String(name || '').trim();
    exec('UPDATE posts SET custom_name = ? WHERE source_id = ? AND post_id = ?', clean || null, source_id, String(post_id));
    const row = one('SELECT * FROM posts WHERE source_id = ? AND post_id = ?', source_id, String(post_id));
    if (!row) throw bad(404, '游戏不存在');
    return { ok: true, game: await gameDetail(source_id, row, enrichGameRow(row)) };
  });
  app.post('/api/games/meta-refresh', async (req) => {
    const { source_id, post_id, concept_id } = req.body || {};
    let cid = Number(concept_id || 0);
    let row = null;
    if (source_id && post_id) {
      row = one('SELECT * FROM posts WHERE source_id = ? AND post_id = ?', source_id, String(post_id));
      if (row && !cid) cid = Number(row.concept_id || 0);
    }
    if ((!cid || cid <= 0) && !row) throw bad(400, '该游戏没有关联 PlayStation Store Concept ID');
    const meta = cid > 0 ? await refreshStoreMeta(cid) : null;
    if (row && !meta?.description) {
      await refreshPostMeta(row);
      row = one('SELECT * FROM posts WHERE source_id = ? AND post_id = ?', source_id, String(post_id));
    }
    if (row) return { ok: true, game: await gameDetail(source_id, row, enrichGameRow(row)) };
    return { ok: true, concept_id: cid };
  });
  app.get('/api/cover/:conceptId', async (req, reply) => {
    const cid = Number(req.params.conceptId || 0);
    if (!cid || cid <= 0) return reply.code(404).send({ error: 'invalid concept id' });
    const file = getCoverFile(cid);
    if (!file || !fs.existsSync(file)) {
      const sm = one('SELECT found, fetched_at FROM store_meta WHERE concept_id = ?', cid);
      if (sm && sm.fetched_at > 0 && !sm.found) {
        // 商店里没有这款：换成帖子里的封面
        const post = all(`SELECT source_id, post_id, site_meta FROM posts WHERE concept_id = ? AND site_meta LIKE '%"cover":"http%'
                          ORDER BY CAST(post_id AS INTEGER) DESC LIMIT 1`, cid)[0];
        if (post) {
          return reply.code(302).header('Cache-Control', 'no-store')
            .header('Location', `/api/post-cover/${encodeURIComponent(post.source_id)}/${encodeURIComponent(post.post_id)}`).send();
        }
      }
      // 不能等商店下载：浏览器对同一站点只有 6 个连接，一页上百张封面会把列表接口堵住
      ensureCoverFile(cid, { priority: true }).catch(() => {});
      return reply.code(404).header('Cache-Control', 'no-store').send({ error: 'cover not ready' });
    }
    const buf = fs.readFileSync(file);
    const mime = detectImageMime(buf);
    reply
      .header('Content-Type', mime)
      .header('Cache-Control', 'public, max-age=604800')
      .send(buf);
  });
  app.get('/api/post-cover/:sourceId/:postId', async (req, reply) => {
    const row = one('SELECT site_meta FROM posts WHERE source_id = ? AND post_id = ?', req.params.sourceId, String(req.params.postId));
    const url = siteCoverUrl(row);
    if (!url) return reply.code(404).header('Cache-Control', 'no-store').send({ error: 'cover not available' });
    const file = await postCoverFile(url);
    // 盘架这边下不下来（连不上图床）就让浏览器自己去取
    if (!file) return reply.code(302).header('Cache-Control', 'no-store').header('Location', url).send();
    const buf = fs.readFileSync(file);
    reply
      .header('Content-Type', detectImageMime(buf))
      .header('Cache-Control', 'public, max-age=604800')
      .send(buf);
  });
  app.post('/api/games/remove-preview', async (req) => {
    const { source_id, post_ids = [], formats = null } = req.body || {};
    if (!getSource(source_id)) throw bad(400, '需要指定来源');
    if (!post_ids.length) throw bad(400, '请选择要删除的游戏');
    if (post_ids.length > 200) throw bad(400, '一次最多删除 200 个游戏');
    return { games: await resolveRemoval(source_id, post_ids, { formats: formats?.length ? formats : null }) };
  });
  app.post('/api/games/remove', async (req) => {
    const { source_id, post_ids = [], reset_only = false, formats = null } = req.body || {};
    if (!getSource(source_id)) throw bad(400, '需要指定来源');
    if (!post_ids.length) throw bad(400, '请选择要删除的游戏');
    const only = formats?.length ? formats : null;
    if (reset_only) {
      post_ids.forEach(pid => resetLinks(source_id, String(pid), only));
      return { ok: true, reset: post_ids.length };
    }
    return { job: jobs.enqueue('remove', { source_id, params: { post_ids: post_ids.map(String), ...(only ? { formats: only } : {}) }, dedupe: false }) };
  });

  // ---------- 自制程序（盘游 docs/adr/0016） ----------
  // 图标以 base64 放在 JSON 里，默认的 1 MB 请求体上限不够
  const iconBody = { bodyLimit: 8 * 1024 ** 2 };
  app.get('/api/homebrew', async () => ({ rows: listHomebrew() }));
  // except：更新时这个程序自己的编号
  app.post('/api/homebrew/inspect', async (req) => {
    const { icon, ...info } = await inspectHomebrew(req.body?.path);
    let serial_error = null;
    try { if (info.found) checkSerial(info.serial, { except: req.body?.except || null, src: info.path }); } catch (e) { serial_error = e.message; }
    return { ...info, serial_error, icon_b64: icon ? icon.toString('base64') : null };
  });
  // 页面里用户拖进来 param.json 时，在这里校验读出的编号；path 是要添加的目录
  app.get('/api/homebrew/check-serial', async (req) => {
    try {
      return { serial: checkSerial(req.query.serial, { except: req.query.except ? String(req.query.except).toUpperCase() : null, src: req.query.path || null }), error: null };
    } catch (e) {
      return { serial: null, error: e.message };
    }
  });
  app.post('/api/homebrew', iconBody, async (req) => ({ homebrew: await addHomebrew(req.body || {}) }));
  app.put('/api/homebrew/:serial', iconBody, async (req) => ({ homebrew: await editHomebrew(req.params.serial, req.body || {}) }));
  app.post('/api/homebrew/:serial/update', iconBody, async (req) => ({ homebrew: await updateHomebrew(req.params.serial, req.body || {}) }));
  app.delete('/api/homebrew/:serial', async (req) => removeHomebrew(req.params.serial));
  app.get('/api/homebrew/:serial/icon', async (req, reply) => {
    const buf = homebrewIcon(req.params.serial);
    reply.header('Content-Type', detectImageMime(buf)).header('Cache-Control', 'public, max-age=604800').send(buf);
  });

  // ---------- 任务 ----------
  app.get('/api/job-types', async () => jobs.jobTypes());
  app.get('/api/jobs', async (req) => jobs.listJobs({ ...req.query, limit: Number(req.query.limit) || 50, offset: Number(req.query.offset) || 0 }));
  app.get('/api/jobs/:id', async (req) => jobs.getJob(Number(req.params.id)) || Promise.reject(bad(404, '任务不存在')));
  app.get('/api/jobs/:id/logs', async (req) => req.query.tail ? jobs.jobLogsTail(Number(req.params.id), Math.min(Number(req.query.tail), 5000)) : jobs.jobLogs(Number(req.params.id), Number(req.query.after) || 0, Math.min(Number(req.query.limit) || 500, 5000)));
  app.post('/api/jobs', async (req) => {
    const { type, source_id = null, params = {} } = req.body || {};
    if (['crawl', 'transfer', 'probe', 'dedupe'].includes(type) && !getSource(source_id)) throw bad(400, '需要指定来源');
    if (type === 'remove') throw bad(400, '请在游戏库里选择游戏后删除');
    if (type === 'normalize_plan' || type === 'normalize_exec' || type === 'prune') {
      throw bad(400, '该任务类型已移除');
    }
    return jobs.enqueue(type, { source_id, params, trigger: req.headers['x-ps5watch-cli'] ? 'cli' : 'manual' });
  });
  app.post('/api/jobs/:id/pause', async (req) => jobs.pauseJob(req.params.id));
  app.post('/api/jobs/:id/resume', async (req) => jobs.resumeJob(req.params.id));
  app.post('/api/jobs/:id/cancel', async (req) => jobs.cancelJob(req.params.id));
  app.post('/api/jobs/:id/rerun', async (req) => jobs.rerunJob(req.params.id));
  app.post('/api/pipeline', async (req) => ({ jobs: runPipeline({ trigger: req.headers['x-ps5watch-cli'] ? 'cli' : 'manual', ...(req.body || {}) }) }));

  // ---------- 设置 ----------
  app.get('/api/settings', async () => ({ settings: getSettings(), defaults: DEFAULTS }));
  app.put('/api/settings', async (req) => ({ settings: updateSettings(req.body || {}) }));

  // ---------- 账号 ----------
  app.get('/api/account', async (req) => ({ ...(await accountStatus({ fresh: req.query.fresh === '1' })), login: loginState() }));
  app.post('/api/account/login', async () => startLogin());
  app.post('/api/account/login/cancel', async () => { cancelLogin(); return loginState(); });
  app.post('/api/account/login/manual', async (req) => {
    try {
      return await saveManualLogin(req.body || {});
    } catch (e) {
      throw bad(400, e.message);
    }
  });
  bus.on('account-changed', invalidateAccount);

  // ---------- 网盘 ----------
  app.get('/api/storage/du', async (req) => {
    const path = req.query.path || '/';
    let rows = duChildren(path);
    let live = false;
    // 用量扫只缓存「这一层」子项；点进 @folder/@exfat 时通常没有下一级缓存。
    // 没缓存就当场 listDir，先让人能浏览；列失败时不要误报「目录不存在」（尤其是用量里还能看到它）。
    if (!rows.length) {
      let list;
      try {
        list = await bd.listDir(path);
      } catch (e) {
        throw bad(502, e.message || '列目录失败');
      }
      if (list === null) {
        const known = one('SELECT scanned_at, size, files FROM du_results WHERE path = ?', path);
        // 父级用量扫过它 → 不能当成没有；退回未统计态，让用户还能点扫描
        if (known) {
          return { path, rows: [], total: 0, scanned_at: known.scanned_at || '', live: false, missing: false, unscanned: true };
        }
        return { path, rows: [], total: 0, scanned_at: '', live: true, missing: true };
      }
      live = true;
      const join = (dir, name) => (dir === '/' ? '' : dir) + '/' + name;
      rows = list.map(e => {
        const full = join(path, e.name);
        const cached = one('SELECT * FROM du_results WHERE path = ?', full);
        if (cached) {
          return {
            ...cached,
            size: cached.size == null ? null : Number(cached.size),
            files: cached.files == null ? null : Number(cached.files),
            is_dir: Number(cached.is_dir) ? 1 : 0,
          };
        }
        return {
          path: full, parent: path, name: e.name, is_dir: e.isdir ? 1 : 0,
          size: e.isdir ? null : e.size, files: e.isdir ? null : 1, dirs: 0, fails: 0, scanned_at: '',
        };
      }).sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0) || a.name.localeCompare(b.name));
    }
    const sized = rows.filter(r => r.size != null);
    return {
      path, rows, live, missing: false, unscanned: false,
      total: sized.reduce((a, r) => a + Number(r.size), 0),
      scanned_at: rows.reduce((a, r) => (r.scanned_at > a ? r.scanned_at : a), ''),
    };
  });
  app.get('/api/storage/ls', async (req) => ({ path: req.query.path || '/', rows: (await bd.listDir(req.query.path || '/')) || [] }));

  // ---------- 消息 ----------
  app.get('/api/events', async (req) => all('SELECT * FROM events ORDER BY id DESC LIMIT ?', Math.min(Number(req.query.limit) || 100, 500)));
  app.post('/api/events/read-all', async () => { exec('UPDATE events SET read = 1 WHERE read = 0'); bus.emit('event', null); return { ok: true }; });
  app.post('/api/notify/test', async (req) => {
    const n = getSettings().notify;
    const results = {};
    if (req.body?.channel !== 'webhook') results.toast = await toast('盘架 测试通知', '能看到这条说明 Windows 通知已开启').then(() => 'ok', e => e.message);
    if (req.body?.channel !== 'toast' && n.webhook_url) results.webhook = await webhook(n.webhook_url, n.webhook_format, '盘架 测试通知', '能收到这条说明 Webhook 配置正确').then(() => 'ok', e => e.message);
    return results;
  });
}
