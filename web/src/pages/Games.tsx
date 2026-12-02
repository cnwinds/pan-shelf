import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CloudDownload,
  Trash2,
  RotateCcw,
  ExternalLink,
  Copy,
  Check,
  AlertTriangle,
  Folder,
  File,
  RefreshCw,
  X,
  CheckSquare,
  Radar,
  SkipForward,
  Undo2,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  ChevronDown,
  Pencil,
} from 'lucide-react';
import { api, type BlockedAdd, type FormatState, type Game, type GameFormat, type GameLink, type GameReview, type InstallPlan, type Job, type LinkPlan, type PanFolder, type PanState, type PlanFile, type RemovalPreview, type Review, type ReviewBrief } from '../lib/api';
import { useAccount, useSetup, useSources } from '../lib/hooks';
import { Dropdown } from '../components/Dropdown';
import { Chip, Empty, ErrorNote, Modal, cx, linkStatus } from '../components/ui';
import { HOMEBREW_SOURCE, HomebrewLibrary, SourcePicker } from './Homebrew';
import { bytes, dateTime, hueFrom, storageDirPath } from '../lib/format';

const PRIMARY_FILTERS: { id: string; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'transferred', label: '已入盘' },
  { id: 'pending_transfer', label: '转存中' },
  { id: 'available', label: '未入盘' },
];

const SORT_OPTIONS = [
  { value: 'newest', label: '最新收录' },
  { value: 'pan_first', label: '已入盘' },
  { value: 'updated', label: '最近更新' },
  { value: 'rating', label: '评分最高' },
  { value: 'release', label: '发售日期（新→旧）' },
  { value: 'title', label: '按名称' },
];

const EXTRA_FILTERS: { id: string; label: string }[] = [
  { id: 'pending_detail', label: '待抓详情' },
  { id: 'transfer_failed', label: '转存失败' },
  { id: 'detail_failed', label: '抓取失败' },
  { id: 'no_link', label: '无网盘链接' },
  { id: 'skipped', label: '已跳过' },
  { id: 'reviewed', label: '盘游评过' },
];

const REGION_NAMES: Record<string, string> = {
  UP: '美服',
  EP: '欧服',
  JP: '日服',
  HP: '港服',
  KP: '韩服',
  IP: '国服',
  AS: '亚服',
};

const FORMAT_LABELS: Record<string, { label: string; cls: string }> = {
  folder: { label: '文件夹', cls: 'bg-line-2 text-ink-2' },
  zstd: { label: 'ZSTD', cls: 'bg-ok-soft text-ok' },
  exfat: { label: 'exFAT', cls: 'bg-ok-soft text-ok' },
  ffpkg: { label: 'ffpkg', cls: 'bg-line-2 text-ink-2' },
  ffpfs: { label: 'ffpfs', cls: 'bg-line-2 text-ink-2' },
  pkg: { label: 'fPKG', cls: 'bg-line-2 text-[#7aa8ff]' },
  unknown: { label: '未标注', cls: 'bg-line-2 text-muted' },
};
const FORMAT_ORDER: GameFormat[] = ['folder', 'pkg', 'zstd', 'exfat', 'unknown'];
const FORMAT_STATE_LABELS: Record<FormatState['state'], { label: string; cls: string }> = {
  in_pan: { label: '已在网盘', cls: 'bg-ok-soft text-ok' },
  queued: { label: '排队转存', cls: 'bg-line-2 text-[#7aa8ff]' },
  available: { label: '可加入', cls: 'bg-line-2 text-ink-2' },
  bad: { label: '盘游说不能玩', cls: 'bg-bad-soft text-bad' },
  failed: { label: '转存失败', cls: 'bg-bad-soft text-bad' },
  none: { label: '没有可用链接', cls: 'bg-line-2 text-muted' },
};
const formatText = (f: FormatState) =>
  `${FORMAT_LABELS[f.format].label}${f.version ? ` ${f.version}` : ''}${f.firmware ? ` · 固件 ${f.firmware}.xx+` : ''}`;

// 每页大约这么多个，实际取「列数 × 行数」，保证每页最后一行是满的
const TARGET_PAGE_SIZE = 120;

// 读取封面墙实际排出的列数（用一个同样式、零高度的探针网格，随窗口宽度变化）
function useShelfColumns() {
  const ref = useRef<HTMLDivElement>(null);
  const [cols, setCols] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const tracks = getComputedStyle(el).gridTemplateColumns.split(' ').filter(Boolean).length;
      setCols(Math.max(1, tracks));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, cols] as const;
}


const LANG_NAMES: Record<string, string> = {
  zh: '中文', ch: '中文', en: '英语', ja: '日语', ko: '韩语', fr: '法语', de: '德语', es: '西班牙语', it: '意大利语',
  pt: '葡萄牙语', ru: '俄语', ar: '阿拉伯语', pl: '波兰语', nl: '荷兰语', th: '泰语', tr: '土耳其语', sv: '瑞典语',
  da: '丹麦语', fi: '芬兰语', no: '挪威语', cs: '捷克语', hu: '匈牙利语', el: '希腊语', id: '印尼语', vi: '越南语', uk: '乌克兰语',
};
function langLabels(codes: string[]): string {
  const names = codes.map(c => LANG_NAMES[c.toLowerCase().split('-')[0]] || c);
  return [...new Set(names)].join('、');
}
const CLASS_NAMES: Record<string, string> = { GAME_BUNDLE: '捆绑包', PREMIUM_EDITION: '高级版', ADD_ON_PACK: '附加内容', DEMO: '试玩版' };
const classLabel = (c: string) => CLASS_NAMES[c] || c;

function splitSerial(serial: string | null | undefined, postId: string): [string, string] {
  const s = (serial || '').trim().toUpperCase();
  const m = s.match(/^([A-Z]{4})(\d{5})$/);
  if (m) return [m[1], m[2]];
  return ['POST', postId.slice(-5).padStart(5, '0')];
}

function getPanState(g: Game): PanState {
  if (g.pan_state) return g.pan_state;
  const st = new Set(g.links.map(l => l.status));
  if (st.has('saved') || st.has('exists')) return 'in_pan';
  if (st.has('pending')) return 'queued';
  if (st.has('available')) return 'available';
  if (g.status === 'pending_detail') return 'pending_detail';
  if (g.status === 'failed' || g.links.some(l => l.status.startsWith('err_') || l.status === 'exc')) return 'failed';
  return 'no_link';
}

// 「PS5 上 2026/10/18」
export function reviewWhere(r: Review): string {
  return `${r.device || '盘游'} 上 ${new Date(r.at * 1000).toLocaleDateString('zh-CN')}`;
}
export function reviewVerdict(r: Review): string {
  const fmt = r.format ? FORMAT_LABELS[r.format]?.label || r.format : '';
  const extra = [fmt && `${fmt} 版`, r.firmware && `固件 ${r.firmware}`].filter(Boolean).join('，');
  return `${r.playable ? '能正常玩' : '不能玩'}${r.note ? `：${r.note}` : ''}${extra ? `（${extra}）` : ''}`;
}

function tileReviewTitle(r: ReviewBrief): string {
  return r.exact
    ? `盘游里评过这份资源：${reviewWhere(r)}标记${reviewVerdict(r)}`
    : `盘游评过这个游戏（${reviewWhere(r)}标记${reviewVerdict(r)}），但不一定是这里的这份资源`;
}

function TileReview({ r }: { r: ReviewBrief }) {
  if (r.playable) return null;
  return <span className={cx('tile-review', !r.exact && 'loose')} aria-hidden="true" />;
}

// 来源下拉里选「自制程序」时列自制程序，不是游戏
export function Games() {
  const [sp, setSp] = useSearchParams();
  const { data: sources } = useSources();
  if (sp.get('source') !== HOMEBREW_SOURCE) return <GameLibrary />;
  const pick = (id: string) => {
    const next = new URLSearchParams(sp);
    next.set('source', id);
    next.delete('page');
    setSp(next, { replace: true });
  };
  return <HomebrewLibrary sourcePicker={sources && <SourcePicker sources={sources} value={HOMEBREW_SOURCE} onChange={pick} />} />;
}

function GameLibrary() {
  const [sp, setSp] = useSearchParams();
  const { data: sources } = useSources();
  const { data: acc } = useAccount();
  const setup = useSetup();
  const sourceId = sp.get('source') || sources?.find(s => s.enabled)?.id || sources?.[0]?.id || '';
  const view = sp.get('view') || 'all';
  const sort = sp.get('sort') || 'newest';
  const page = Math.max(1, Number(sp.get('page') || 1));
  const q = sp.get('q') || '';
  const cnOnly = sp.get('cn') === '1';
  const multiOnly = sp.get('multi') === '1';

  const [probeRef, cols] = useShelfColumns();
  const pageSize = cols ? cols * Math.max(3, Math.round(TARGET_PAGE_SIZE / cols)) : 0;

  const [batchMode, setBatchMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // ?game=<帖子编号> 打开时直接打开这个游戏的详情（网盘页的编排列表点过来）
  const [activePostId, setActivePostId] = useState<string | null>(() => sp.get('game'));
  const [removing, setRemoving] = useState<string[] | null>(null);
  const [removeFormats, setRemoveFormats] = useState<GameFormat[] | undefined>(undefined);
  const [addingBatch, setAddingBatch] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const qc = useQueryClient();

  const updateParams = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(sp);
    Object.entries(patch).forEach(([k, v]) => (v ? next.set(k, v) : next.delete(k)));
    if (!('page' in patch)) next.delete('page');
    setSp(next, { replace: true });
  };

  useEffect(() => {
    setSelected(new Set());
  }, [view, sourceId, page, q, cnOnly, multiOnly]);

  const facets = useQuery({
    queryKey: ['facets', sourceId],
    queryFn: () => api.get<Record<string, number>>(`/games/facets?source_id=${sourceId}`),
    enabled: !!sourceId,
  });
  const narrowed = !!q || cnOnly || multiOnly;
  const narrowedFacets = useQuery({
    queryKey: ['facets', sourceId, q, cnOnly, multiOnly],
    queryFn: () =>
      api.get<Record<string, number>>(
        `/games/facets?source_id=${sourceId}&q=${encodeURIComponent(q)}${cnOnly ? '&cn=1' : ''}${multiOnly ? '&multi=1' : ''}`
      ),
    enabled: !!sourceId && narrowed,
    placeholderData: keepPreviousData,
  });
  const viewCounts = narrowed ? narrowedFacets.data : facets.data;

  const games = useQuery({
    queryKey: ['games', sourceId, view, sort, q, page, pageSize, cnOnly, multiOnly],
    queryFn: () =>
      api.get<{ total: number; rows: Game[] }>(
        `/games?source_id=${sourceId}&view=${view}&sort=${sort}&page=${page}&size=${pageSize}&q=${encodeURIComponent(q)}` +
          `${cnOnly ? '&cn=1' : ''}${multiOnly ? '&multi=1' : ''}`
      ),
    enabled: !!sourceId && pageSize > 0,
    placeholderData: keepPreviousData,
  });

  const refreshAll = () => {
    qc.invalidateQueries({ queryKey: ['games'] });
    qc.invalidateQueries({ queryKey: ['game-detail'] });
    qc.invalidateQueries({ queryKey: ['facets'] });
    qc.invalidateQueries({ queryKey: ['overview'] });
  };

  const [blocked, setBlocked] = useState<BlockedAdd[] | null>(null);

  const action = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api.post<{ job?: Job | null; changed?: number; cancelled?: number; reset_links?: number; reset_posts?: number; games?: number; blocked?: BlockedAdd[] }>(
        '/games/actions',
        { source_id: sourceId, ...body }
      ),
    onSuccess: (r, body) => {
      setSelected(new Set());
      refreshAll();
      const a = body.action;
      if (a === 'add' && r.blocked?.length) {
        setBlocked(r.blocked);
        if (!r.games) return setNotice(null);
      }
      setNotice(
        a === 'retry_failed'
          ? `已重置 ${r.reset_links} 条失败链接、${r.reset_posts} 个抓取失败的游戏${r.job ? '，转存任务已启动' : ''}`
          : a === 'add'
            ? `已把 ${r.games} 个游戏加入转存队列，正在后台转存入盘${r.blocked?.length ? `；另外 ${r.blocked.length} 个盘游标记过不能玩，没有加入` : ''}`
            : a === 'cancel_transfer'
              ? `已取消 ${r.cancelled} 条待转存链接的排队`
              : a === 'skip'
                ? `已跳过 ${r.changed} 条链接`
                : a === 'unskip'
                  ? `已恢复 ${r.changed} 条链接`
                  : r.job
                    ? `已启动任务 #${r.job.id}`
                    : '操作已完成'
      );
    },
  });

  const rows = games.data?.rows || [];
  const total = games.data?.total || 0;
  const pages = Math.max(1, Math.ceil(total / (pageSize || TARGET_PAGE_SIZE)));

  // 窗口变宽变窄导致每页数量变化时，换算页码，让当前看到的第一个游戏仍在当前页
  const prevSize = useRef(0);
  useEffect(() => {
    const before = prevSize.current;
    prevSize.current = pageSize;
    if (!before || !pageSize || before === pageSize || page <= 1) return;
    const firstIndex = (page - 1) * before;
    updateParams({ page: String(Math.floor(firstIndex / pageSize) + 1) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageSize]);

  // 页码超出范围（比如筛选后总数变少）时回到最后一页
  useEffect(() => {
    if (games.data && !games.isPlaceholderData && page > pages) updateParams({ page: pages > 1 ? String(pages) : null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [games.data, pages, page]);

  const goPage = (n: number) => {
    const target = Math.min(pages, Math.max(1, Math.round(n)));
    if (target === page) return;
    updateParams({ page: target > 1 ? String(target) : null });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  const queuedCount = facets.data?.pending_transfer ?? 0;
  const failedCount = (facets.data?.transfer_failed || 0) + (facets.data?.detail_failed || 0);

  const toggleSelect = (postId: string) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(postId)) next.delete(postId);
      else next.add(postId);
      return next;
    });
  };

  const selectedIds = [...selected];
  const activeGameFromList = rows.find(r => r.post_id === activePostId) || null;
  // 所选游戏里还能加入网盘的各种格式；不止一种时先问加哪些
  const batchFormats = FORMAT_ORDER.filter(f =>
    rows.some(r => selected.has(r.post_id) && r.formats?.some(x => x.format === f && x.state === 'available'))
  );
  const openRemove = (ids: string[], formats?: GameFormat[]) => {
    setRemoveFormats(formats);
    setRemoving(ids);
  };
  const isExtraView = EXTRA_FILTERS.some(f => f.id === view);

  return (
    <>
      <div className="library-toolbar">
        <div className="toolbar-group">
          <h1 className="library-title">
            游戏库 {games.data && <span className="count">{total}</span>}
          </h1>
          {sources && <SourcePicker sources={sources} value={sourceId} onChange={v => updateParams({ source: v })} />}

          <div className="filters" role="tablist" aria-label="网盘状态筛选">
            {PRIMARY_FILTERS.map(f => {
              const count = viewCounts?.[f.id];
              if (f.id === 'pending_transfer' && !queuedCount && view !== 'pending_transfer') return null;
              const isOn = view === f.id;
              return (
                <button
                  key={f.id}
                  type="button"
                  role="tab"
                  aria-selected={isOn}
                  className={cx(isOn && 'on')}
                  onClick={() => updateParams({ view: f.id === 'all' ? null : f.id })}
                >
                  <span>{f.label}</span>
                  {count !== undefined && <span className="f-num">{count}</span>}
                </button>
              );
            })}
            <Dropdown
              className={cx('filters-more', isExtraView && 'on')}
              value={isExtraView ? view : ''}
              onChange={v => updateParams({ view: v || null })}
              placeholder="更多状态"
              ariaLabel="更多状态筛选"
              options={[
                ...(isExtraView ? [{ value: '', label: '全部状态' }] : []),
                ...EXTRA_FILTERS.map(f => ({ value: f.id, label: f.label, hint: viewCounts?.[f.id] ?? 0 })),
              ]}
            />
          </div>
        </div>

        <div className="toolbar-group">
          <button
            type="button"
            className={cx('chip-toggle', cnOnly && 'on')}
            onClick={() => updateParams({ cn: cnOnly ? null : '1' })}
            title="只看 PS Store 标注有中文字幕或中文语音的游戏"
            aria-pressed={cnOnly}
          >
            {cnOnly && <Check size={12} strokeWidth={3} />}
            有中文
          </button>
          <button
            type="button"
            className={cx('chip-toggle', multiOnly && 'on')}
            onClick={() => updateParams({ multi: multiOnly ? null : '1' })}
            title="只看支持 2 人及以上同屏游玩的游戏"
            aria-pressed={multiOnly}
          >
            {multiOnly && <Check size={12} strokeWidth={3} />}
            多人同屏
          </button>

          <span className="toolbar-divider" aria-hidden="true" />

          <Dropdown
            className="dropdown-field"
            align="right"
            icon={<ArrowUpDown size={13} />}
            value={sort}
            onChange={v => updateParams({ sort: v === 'newest' ? null : v })}
            ariaLabel="排序方式"
            options={SORT_OPTIONS}
          />

          <span className="toolbar-divider" aria-hidden="true" />

          {failedCount > 0 && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => action.mutate({ action: 'retry_failed' })}
              disabled={action.isPending}
              title="重试所有抓取失败或转存失败的游戏"
            >
              <RotateCcw size={13} />
              重试失败 <span className="num opacity-70">{failedCount}</span>
            </button>
          )}
          <button
            type="button"
            className={cx('btn btn-sm toolbar-btn', batchMode && 'btn-primary')}
            onClick={() => {
              setBatchMode(v => !v);
              setSelected(new Set());
            }}
          >
            <CheckSquare size={14} />
            {batchMode ? '退出批量' : '批量管理'}
          </button>
        </div>
      </div>

      {notice && (
        <div className="mb-4 flex items-center justify-between rounded-lg border border-[#5fd3a0]/30 bg-[#5fd3a0]/10 px-4 py-2.5 text-[13px] text-[#5fd3a0]">
          <span>{notice}</span>
          <button className="text-xs underline opacity-80 hover:opacity-100" onClick={() => setNotice(null)}>
            知道了
          </button>
        </div>
      )}
      <ErrorNote error={action.error} />

      {batchMode && (
        <div className="sticky top-[72px] z-20 mb-5 flex flex-wrap items-center gap-2.5 rounded-xl border border-[#4d8bff]/40 bg-[#1a2232]/95 px-4 py-3 shadow-xl backdrop-blur">
          <span className="mr-1 text-[13px]">
            已选 <strong className="num text-[#4d8bff]">{selected.size}</strong> 款游戏
          </span>
          <button
            className="btn btn-sm"
            onClick={() =>
              setSelected(selected.size === rows.length ? new Set() : new Set(rows.map(r => r.post_id)))
            }
          >
            {selected.size === rows.length && rows.length > 0 ? '取消全选本页' : '全选本页'}
          </button>
          <button
            className="btn btn-sm btn-primary"
            disabled={!selectedIds.length || action.isPending}
            onClick={() =>
              batchFormats.length > 1 ? setAddingBatch(true) : action.mutate({ action: 'add', post_ids: selectedIds })
            }
          >
            <CloudDownload size={13} />
            加入网盘
          </button>
          <button
            className="btn btn-sm btn-danger"
            disabled={!selectedIds.length || action.isPending}
            onClick={() => openRemove(selectedIds)}
          >
            <Trash2 size={13} />
            退出网盘（释放空间）
          </button>
          <button
            className="btn btn-sm"
            disabled={!selectedIds.length || action.isPending}
            onClick={() => action.mutate({ action: 'recrawl', post_ids: selectedIds })}
          >
            <Radar size={13} />
            重新采集
          </button>
          <button
            className="ml-auto text-xs text-muted hover:text-white"
            onClick={() => {
              setSelected(new Set());
              setBatchMode(false);
            }}
          >
            完成批量管理
          </button>
        </div>
      )}

      {games.isPending ? (
        <div className="shelf" aria-busy="true" aria-label="正在加载游戏库">
          {Array.from({ length: cols ? cols * 2 : 14 }, (_, i) => (
            <div key={i} className="tile-skel" aria-hidden="true">
              <div className="skel skel-art" />
              <div className="skel skel-line" />
              <div className="skel skel-line short" />
            </div>
          ))}
        </div>
      ) : rows.length === 0 && setup.ready && !setup.done && !q ? (
        <div className="panel py-16">
          <Empty title="先完成初始设置">
            登录百度网盘、添加采集来源、确认转存目录，三步就能开始采集游戏。
            <div className="mt-4"><Link to="/settings" className="btn btn-primary">去设置（已完成 {setup.count}/3）</Link></div>
          </Empty>
        </div>
      ) : rows.length === 0 ? (
        <div className="panel py-16">
          <Empty title="没有找到匹配的游戏">
            {q ? '试试更换搜索关键词或清空顶部搜索框。' : '切换右上方的筛选条件查看其它状态的游戏。'}
          </Empty>
        </div>
      ) : (
        <div className="shelf" role="list">
          {rows.map(g => (
            <GameTile
              key={g.post_id}
              game={g}
              batchMode={batchMode}
              selected={selected.has(g.post_id)}
              onSelect={() => toggleSelect(g.post_id)}
              onOpen={() => setActivePostId(g.post_id)}
              onQuickAdd={() => action.mutate({ action: 'add', post_ids: [g.post_id] })}
              onQuickRemove={() => openRemove([g.post_id])}
              onQuickCancel={() => action.mutate({ action: 'cancel_transfer', post_ids: [g.post_id] })}
              busy={action.isPending}
            />
          ))}
        </div>
      )}

      <div ref={probeRef} className="shelf shelf-probe" aria-hidden="true" />

      {pages > 1 && (
        <Pager
          page={page}
          pages={pages}
          total={total}
          pageSize={pageSize}
          queuedCount={queuedCount}
          onGo={goPage}
        />
      )}

      {activePostId && (
        <GameDrawer
          sourceId={sourceId}
          postId={activePostId}
          initialGame={activeGameFromList}
          quotaFree={acc?.quota?.free}
          onClose={() => setActivePostId(null)}
          onAdd={(force, formats) => action.mutate({ action: 'add', post_ids: [activePostId], force, formats })}
          onCancelTransfer={() => action.mutate({ action: 'cancel_transfer', post_ids: [activePostId] })}
          onRemove={formats => openRemove([activePostId], formats)}
          onRecrawl={() => action.mutate({ action: 'recrawl', post_ids: [activePostId] })}
          onLinkAction={(act, surl, force) => action.mutate({ action: act, surls: [surl], force })}
          busy={action.isPending}
          onUpdated={refreshAll}
        />
      )}

      {removing && (
        <RemoveDialog
          sourceId={sourceId}
          postIds={removing}
          formats={removeFormats}
          onClose={() => setRemoving(null)}
          onDone={msg => {
            setRemoving(null);
            setSelected(new Set());
            refreshAll();
            setNotice(msg);
          }}
        />
      )}

      {addingBatch && (
        <AddFormatsDialog
          count={selectedIds.length}
          formats={batchFormats}
          busy={action.isPending}
          onClose={() => setAddingBatch(false)}
          onConfirm={formats => {
            action.mutate({ action: 'add', post_ids: selectedIds, formats });
            setAddingBatch(false);
          }}
        />
      )}

      {blocked && (
        <BlockedDialog
          items={blocked}
          busy={action.isPending}
          onClose={() => setBlocked(null)}
          onForce={() => {
            action.mutate({ action: 'add', post_ids: blocked.map(b => b.post_id), force: true });
            setBlocked(null);
          }}
        />
      )}
    </>
  );
}

function BlockedDialog({ items, busy, onClose, onForce }: { items: BlockedAdd[]; busy: boolean; onClose: () => void; onForce: () => void }) {
  return (
    <Modal
      open
      onClose={onClose}
      title={items.length > 1 ? `${items.length} 个游戏盘游标记过不能玩` : '盘游标记过这个游戏不能玩'}
      footer={
        <>
          <button className="btn" onClick={onClose}>不加了</button>
          <button className="btn btn-danger" disabled={busy} onClick={onForce}>仍然加入</button>
        </>
      }
    >
      <div className="space-y-3 text-[13px]">
        <p className="text-muted">
          要转存的分享和你在盘游里评过的那份资源是同一份（文件完全一样），转存下来多半还是玩不了。
          如果后来换了固件或者想再试一次，可以仍然加入。
        </p>
        <div className="max-h-[48vh] space-y-2 overflow-auto pr-1">
          {items.map(b => (
            <div key={b.post_id} className="rounded-lg border border-line bg-[#131a27] p-3">
              <div className="font-medium text-ink">{b.title}</div>
              <div className="mt-1 text-xs text-[#ff8a7a]">{reviewWhere(b.review)}标记{reviewVerdict(b.review)}</div>
            </div>
          ))}
        </div>
      </div>
    </Modal>
  );
}

function AddFormatsDialog({ count, formats, busy, onClose, onConfirm }: {
  count: number; formats: GameFormat[]; busy: boolean; onClose: () => void; onConfirm: (formats: GameFormat[]) => void;
}) {
  const [picked, setPicked] = useState<Set<GameFormat>>(new Set(formats));
  const toggle = (f: GameFormat) => setPicked(prev => {
    const next = new Set(prev);
    if (next.has(f)) next.delete(f); else next.add(f);
    return next;
  });
  return (
    <Modal
      open
      onClose={onClose}
      title={`把 ${count} 个游戏加入网盘`}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn btn-primary" disabled={busy || !picked.size} onClick={() => onConfirm(FORMAT_ORDER.filter(f => picked.has(f)))}>
            <CloudDownload size={14} />
            加入网盘
          </button>
        </>
      }
    >
      <div className="space-y-3 text-[13px]">
        <p className="text-muted">
          这些游戏有不止一种格式。每种格式转存到游戏编号目录下各自的子目录（@folder、@pkg、@zstd、@exfat、@other），盘游安装时可以选装哪种。只要其中一部分格式的，取消勾选其他的。
        </p>
        <div className="flex flex-wrap gap-2">
          {formats.map(f => (
            <button key={f} type="button" className={cx('chip-toggle', picked.has(f) && 'on')} aria-pressed={picked.has(f)} onClick={() => toggle(f)}>
              {picked.has(f) && <Check size={12} strokeWidth={3} />}
              {FORMAT_LABELS[f].label}
            </button>
          ))}
        </div>
      </div>
    </Modal>
  );
}

// 装法一句话：主游戏 + 各补丁的名字，再加要放几个文件
const planBrief = (plan: InstallPlan) =>
  [plan.kind === 'pkg' && '主机安装 PKG',
    plan.layers.map((l, i) => (i === 0 ? '主游戏' : l.name || `补丁 ${i}`)).join(' + '), plan.copies.length > 0 && `放 ${plan.copies.length} 个文件`,
    !!plan.packages?.length && `主机上装 ${plan.packages.length} 个包`]
    .filter(Boolean).join(' · ');

// 每种格式一行：格式、版本、固件、大小，后面跟着盘架排的装法（点开看具体文件）；要用户自己做的步骤另起一行。
// 能加入的可以勾选（只有一种格式时不用勾），已在网盘的可以单独退出，装法可以让大模型重排。
function FormatRows({ formats, links, plans, selectable, picked, onToggle, onRemove, onReanalyze, busy }: {
  formats: FormatState[];
  links: GameLink[];
  plans: Record<string, LinkPlan> | undefined;
  selectable: boolean;
  picked: Set<GameFormat>;
  onToggle: (f: GameFormat) => void;
  onRemove: ((f: GameFormat) => void) | null;
  onReanalyze: (surl: string) => void;
  busy: boolean;
}) {
  const [open, setOpen] = useState<GameFormat | null>(null);
  const indent = selectable ? 'pl-[21px]' : '';
  return (
    <div className="mt-3 divide-y divide-line rounded-lg border border-line bg-[#131a27]">
      {formats.map(f => {
        const st = FORMAT_STATE_LABELS[f.state];
        const link = links.find(l => l.surl === f.surl);
        // 编排按资源库选中的那条链接排，同一种格式有几条链接时不一定是这一条
        const lp = plans?.[f.surl] || Object.values(plans || {}).find(p => links.find(l => l.surl === p.surl)?.format === f.format);
        const plan = lp?.plan;
        const size = plan?.size || link?.share_size;
        const expanded = open === f.format && !!plan;
        return (
          <div key={f.format} className="px-3 py-2 text-xs">
            <div className="flex items-center gap-2">
              {selectable && (f.state === 'available'
                ? <input type="checkbox" checked={picked.has(f.format)} onChange={() => onToggle(f.format)} aria-label={`加入 ${FORMAT_LABELS[f.format].label}`} />
                : <span className="inline-block w-[13px]" />)}
              <span className="shrink-0 font-medium text-ink">{FORMAT_LABELS[f.format].label}</span>
              {f.version && <span className="num shrink-0 text-muted">v{f.version}</span>}
              {f.firmware && <span className="num shrink-0 text-muted" title={`要求固件 ${f.firmware}.xx 或以上`}>{f.firmware}.xx+</span>}
              {size ? <span className="num shrink-0 text-muted">{bytes(size)}</span> : null}
              {f.state !== 'available' && <Chip cls={st.cls}>{st.label}</Chip>}
              {plan ? (
                <button type="button" className="flex min-w-0 flex-1 items-center gap-1 text-left text-muted hover:text-ink"
                  title="盘架排的装法，点开看具体文件" onClick={() => setOpen(expanded ? null : f.format)}>
                  <span className="truncate">{planBrief(plan)}</span>
                  <ChevronDown size={12} className={cx('shrink-0 transition-transform', expanded && 'rotate-180')} />
                </button>
              ) : (
                <span className={cx('min-w-0 flex-1 truncate', lp?.status === 'failed' ? 'text-warn' : 'text-muted')} title={lp?.error || undefined}>
                  {lp?.status === 'failed' ? '装法没排出来' : lp ? '正在排装法…' : ''}
                </span>
              )}
              {lp && (lp.status === 'queued'
                ? <span className="shrink-0 text-[11px] text-muted">重排中</span>
                : (
                  <button type="button" className="shrink-0 text-muted hover:text-ink disabled:opacity-40" disabled={busy} title="让大模型重新排这种格式的装法"
                    onClick={() => onReanalyze(lp.surl)}>
                    <RotateCcw size={12} />
                  </button>
                ))}
              {f.state === 'in_pan' && onRemove && (
                <button type="button" className="shrink-0 text-muted hover:text-bad disabled:opacity-40" disabled={busy} title="只退出这种格式" onClick={() => onRemove(f.format)}>
                  <Trash2 size={12} />
                </button>
              )}
            </div>
            {plan?.notes.map((n, i) => <div key={i} className={cx('mt-1 text-warn', indent)}>{n}</div>)}
            {expanded && <div className={cx('mt-2', indent)}><PlanFiles lp={lp!} /></div>}
          </div>
        );
      })}
    </div>
  );
}

// 页码按钮：首尾页 + 当前页附近，中间用省略号
function pageItems(page: number, pages: number): (number | 'gap')[] {
  const set = new Set([1, pages, page - 1, page, page + 1]);
  if (page <= 3) [2, 3, 4].forEach(n => set.add(n));
  if (page >= pages - 2) [pages - 1, pages - 2, pages - 3].forEach(n => set.add(n));
  const nums = [...set].filter(n => n >= 1 && n <= pages).sort((a, b) => a - b);
  const out: (number | 'gap')[] = [];
  nums.forEach((n, i) => {
    if (i > 0 && n - nums[i - 1] > 1) out.push(n - nums[i - 1] === 2 ? n - 1 : 'gap');
    out.push(n);
  });
  return out;
}

function Pager({
  page,
  pages,
  total,
  pageSize,
  queuedCount,
  onGo,
}: {
  page: number;
  pages: number;
  total: number;
  pageSize: number;
  queuedCount: number;
  onGo: (n: number) => void;
}) {
  const [jump, setJump] = useState('');
  const submitJump = () => {
    const n = Number(jump);
    if (Number.isFinite(n) && n >= 1) onGo(n);
    setJump('');
  };
  const from = (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);

  return (
    <nav className="pager" aria-label="翻页">
      <span className="pager-info">
        第 <strong className="num text-ink">{from}–{to}</strong> 款，共 <strong className="num text-ink">{total}</strong> 款
        {queuedCount > 0 && ` · ${queuedCount} 款正在转存`}
      </span>

      <div className="pager-nav">
        <button type="button" className="pager-btn" disabled={page <= 1} onClick={() => onGo(1)} title="首页" aria-label="首页">
          <ChevronsLeft size={15} />
        </button>
        <button type="button" className="pager-btn" disabled={page <= 1} onClick={() => onGo(page - 1)} title="上一页" aria-label="上一页">
          <ChevronLeft size={15} />
        </button>
        {pageItems(page, pages).map((it, i) =>
          it === 'gap' ? (
            <span key={`gap${i}`} className="pager-gap">…</span>
          ) : (
            <button
              key={it}
              type="button"
              className={cx('pager-btn num', it === page && 'on')}
              aria-current={it === page ? 'page' : undefined}
              onClick={() => onGo(it)}
            >
              {it}
            </button>
          )
        )}
        <button type="button" className="pager-btn" disabled={page >= pages} onClick={() => onGo(page + 1)} title="下一页" aria-label="下一页">
          <ChevronRight size={15} />
        </button>
        <button type="button" className="pager-btn" disabled={page >= pages} onClick={() => onGo(pages)} title="尾页" aria-label="尾页">
          <ChevronsRight size={15} />
        </button>

        <form
          className="pager-jump"
          onSubmit={e => {
            e.preventDefault();
            submitJump();
          }}
        >
          跳至
          <input
            className="num"
            inputMode="numeric"
            value={jump}
            onChange={e => setJump(e.target.value.replace(/\D/g, ''))}
            placeholder={String(page)}
            aria-label="跳转页码"
          />
          页
          <button type="submit" className="pager-btn" disabled={!jump}>
            Go
          </button>
        </form>
      </div>
    </nav>
  );
}

function GameTile({
  game,
  batchMode,
  selected,
  onSelect,
  onOpen,
  onQuickAdd,
  onQuickRemove,
  onQuickCancel,
  busy,
}: {
  game: Game;
  batchMode: boolean;
  selected: boolean;
  onSelect: () => void;
  onOpen: () => void;
  onQuickAdd: () => void;
  onQuickRemove: () => void;
  onQuickCancel: () => void;
  busy: boolean;
}) {
  const [imgFailed, setImgFailed] = useState(false);
  useEffect(() => {
    setImgFailed(false);
  }, [game.cover_url]);

  const panState = getPanState(game);
  const isInPan = panState === 'in_pan';
  const isQueued = panState === 'queued';
  // 盘游说不能玩 → 没法安装，封面用暗色；红框仍表示评价本身
  const isDim = Boolean(game.review && !game.review.playable);
  // 容量角标：已入盘实心，没入盘空心；转存中、异常、待抓详情这些要处理的状态占着这个角就不显示
  const size = isInPan ? game.pan_size || game.share_size : game.share_size;
  const showOutlineSize = !isInPan && !isQueued && panState !== 'failed' && panState !== 'pending_detail' && !!size;

  const hue = hueFrom(game.serial || game.display_name || game.post_id);
  const [prefix, digits] = splitSerial(game.serial, game.post_id);
  const displayName = game.display_name || game.title || `游戏 #${game.post_id}`;
  const showCover = Boolean(game.cover_url) && !imgFailed;

  const handleClick = () => {
    if (batchMode) onSelect();
    else onOpen();
  };

  return (
    <div
      role="listitem"
      tabIndex={0}
      className={cx(
        'tile',
        isInPan && 'is-in-pan',
        isQueued && 'is-queued',
        isDim && 'is-dim',
        selected && 'is-selected'
      )}
      onClick={handleClick}
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handleClick();
        }
      }}
    >
      <div
        className="art"
        style={{ '--hue': hue } as React.CSSProperties}
        title={game.review && !batchMode ? tileReviewTitle(game.review) : undefined}
      >
        <div className="art-id">
          <span>{prefix}</span>
          <strong>{digits}</strong>
        </div>

        {showCover && (
          <img
            src={game.cover_url}
            alt=""
            loading="lazy"
            onError={() => setImgFailed(true)}
          />
        )}

        {batchMode && (
          <div className="tile-check" aria-hidden="true">
            {selected && <Check size={14} strokeWidth={3} />}
          </div>
        )}

        {isInPan && (
          <span className="corner done" title="已入盘">
            {size ? bytes(size) : '已入盘'}
          </span>
        )}
        {showOutlineSize && <span className="corner size-outline" title="还没入盘，这是分享的大小">{bytes(size)}</span>}
        {isQueued && <span className="corner live">转存中</span>}
        {game.review && !batchMode && <TileReview r={game.review} />}
        {panState === 'failed' && <span className="corner err">异常</span>}
        {panState === 'pending_detail' && <span className="corner warn">待抓详情</span>}

        {isQueued && (
          <div className="fill">
            <span className="w-2/5 animate-pulse" />
          </div>
        )}

        {!batchMode && (
          <>
            {isInPan ? (
              <button
                type="button"
                className="tile-quick-action remove"
                disabled={busy}
                onClick={e => {
                  e.stopPropagation();
                  onQuickRemove();
                }}
                title="从百度网盘移除以释放空间"
              >
                退出网盘
              </button>
            ) : isQueued ? (
              <button
                type="button"
                className="tile-quick-action"
                disabled={busy}
                onClick={e => {
                  e.stopPropagation();
                  onQuickCancel();
                }}
                title="取消转存排队"
              >
                取消排队
              </button>
            ) : (
              <button
                type="button"
                className="tile-quick-action add"
                disabled={busy || panState === 'no_link' || panState === 'pending_detail'}
                onClick={e => {
                  e.stopPropagation();
                  onQuickAdd();
                }}
                title="将此游戏转存加入百度网盘"
              >
                + 加入网盘
              </button>
            )}
          </>
        )}
      </div>

      <div className="tile-name" title={displayName}>
        {displayName}
      </div>

      <div className="tile-sub">
        <span className="plat">{game.platform || 'PS5'}</span>
        <span className="num">{game.serial || `#${game.post_id}`}</span>
        {(game.has_cn_sub || game.has_cn_voice) && (
          <span className="tile-cn" title={game.has_cn_voice ? '有中文语音' : '有中文字幕'}>中</span>
        )}
        {game.rating != null && (
          <span className="tile-rating" title={`PS Store 评分 ${game.rating}（${game.rating_count} 人评分）`}>
            ★ {game.rating.toFixed(1)}
          </span>
        )}
      </div>
    </div>
  );
}

function GameDrawer({
  sourceId,
  postId,
  initialGame,
  quotaFree,
  onClose,
  onAdd,
  onCancelTransfer,
  onRemove,
  onRecrawl,
  onLinkAction,
  busy,
  onUpdated,
}: {
  sourceId: string;
  postId: string;
  initialGame: Game | null;
  quotaFree?: number;
  onClose: () => void;
  onAdd: (force?: boolean, formats?: GameFormat[]) => void;
  onCancelTransfer: () => void;
  onRemove: (formats?: GameFormat[]) => void;
  onRecrawl: () => void;
  onLinkAction: (action: string, surl: string, force?: boolean) => void;
  busy: boolean;
  onUpdated: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const detail = useQuery({
    queryKey: ['game-detail', sourceId, postId],
    queryFn: () =>
      api.get<{ game: Game }>(`/games/detail?source_id=${encodeURIComponent(sourceId)}&post_id=${encodeURIComponent(postId)}`),
    enabled: !!sourceId && !!postId,
  });

  const game = detail.data?.game || initialGame;
  const [imgFailed, setImgFailed] = useState(false);
  const [customName, setCustomName] = useState('');
  const [copiedSurl, setCopiedSurl] = useState<string | null>(null);
  const [coverVersion, setCoverVersion] = useState(0);
  const [introOpen, setIntroOpen] = useState(false);

  useEffect(() => {
    if (game) {
      setCustomName(game.custom_name || '');
      setImgFailed(false);
    }
  }, [game?.post_id, game?.custom_name]);

  useEffect(() => setIntroOpen(false), [postId]);

  // 要加入网盘的格式，默认能加的全选
  const formats = game?.formats || [];
  const availableKey = formats.filter(f => f.state === 'available').map(f => f.format).join(',');
  const [pickedFormats, setPickedFormats] = useState<Set<GameFormat>>(new Set());
  useEffect(() => {
    setPickedFormats(new Set(availableKey ? (availableKey.split(',') as GameFormat[]) : []));
  }, [postId, availableKey]);
  const toggleFormat = (f: GameFormat) => setPickedFormats(prev => {
    const next = new Set(prev);
    if (next.has(f)) next.delete(f); else next.add(f);
    return next;
  });
  const multiFormat = formats.length > 1;
  const addPicked = (force?: boolean) => onAdd(force, multiFormat ? FORMAT_ORDER.filter(f => pickedFormats.has(f)) : undefined);
  const reanalyze = useMutation({
    mutationFn: (surl: string) => api.post('/panplay-library/reanalyze', { surl }),
    onSuccess: () => detail.refetch(),
  });

  // 盘游评过同编号的游戏、但还没核对分享内容时，打开详情就列一遍分享看是不是同一份资源
  const needsCheck = !!detail.data?.game.reviews?.some(r => r.match === 'unknown');
  const checkReviews = useMutation({
    mutationFn: () => api.post<{ reviews: GameReview[]; reviews_checked: boolean; errors: string[] }>('/games/check-reviews', { source_id: sourceId, post_id: postId }),
    onSuccess: () => { detail.refetch(); onUpdated(); },
  });
  const checkedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!needsCheck || checkedFor.current === postId) return;
    checkedFor.current = postId;
    checkReviews.mutate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsCheck, postId]);

  // 网盘文件夹没统计过大小时，打开详情就统计一次（递归列目录，大目录要几秒）
  const measure = useMutation({
    mutationFn: (force: boolean) =>
      api.post<{ folders: PanFolder[] }>('/games/pan-size', { source_id: sourceId, post_id: postId, force }),
    onSuccess: () => { detail.refetch(); onUpdated(); },
  });
  const needsMeasure = !!detail.data?.game.pan_folders?.some(f => f.isdir && f.size == null);
  const measuredFor = useRef<string | null>(null);
  useEffect(() => {
    if (!needsMeasure || measuredFor.current === postId) return;
    measuredFor.current = postId;
    measure.mutate(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsMeasure, postId]);

  const refreshMeta = useMutation({
    mutationFn: () =>
      api.post<{ ok: boolean; game?: Game }>('/games/meta-refresh', {
        source_id: sourceId,
        post_id: postId,
        concept_id: game?.concept_id,
      }),
    onSuccess: () => {
      setImgFailed(false);
      setCoverVersion(v => v + 1);
      detail.refetch();
      onUpdated();
    },
  });

  const renameMut = useMutation({
    mutationFn: (name: string) =>
      api.post<{ ok: boolean; game: Game }>('/games/rename', {
        source_id: sourceId,
        post_id: postId,
        name,
      }),
    onSuccess: () => {
      detail.refetch();
      onUpdated();
    },
  });

  if (!game) return null;

  const panState = getPanState(game);
  const isInPan = panState === 'in_pan';
  const isQueued = panState === 'queued';
  const knownBad = game.reviews?.find(r => r.match === 'this' && !r.playable);
  const hue = hueFrom(game.serial || game.display_name || game.post_id);
  const [prefix, digits] = splitSerial(game.serial, game.post_id);
  const coverSrc = game.cover_url
    ? `${game.cover_url}${coverVersion ? `${game.cover_url.includes('?') ? '&' : '?'}r=${coverVersion}` : ''}`
    : '';
  const hasCover = Boolean(coverSrc) && !imgFailed;

  const displayName = game.display_name || game.title || `游戏 #${game.post_id}`;
  const subTitle =
    game.en_title && game.en_title !== displayName
      ? game.en_title
      : game.store_name && game.store_name !== displayName
        ? game.store_name
        : '';

  const savedLink = game.links.find(l => l.status === 'saved' || l.status === 'exists');
  const folders = game.pan_folders || [];
  const panSize =
    folders.length && folders.every(f => f.size != null)
      ? folders.reduce((s, f) => s + (f.size || 0), 0)
      : game.pan_size || 0;
  const preferredLink =
    savedLink ||
    game.links.find(l => l.status === 'available' || l.status === 'pending') ||
    game.links[0];
  const primaryFormat =
    preferredLink?.format && preferredLink.format !== 'unknown'
      ? FORMAT_LABELS[preferredLink.format]?.label
      : null;

  return (
    <>
      <div className="drawer-backdrop" onClick={onClose} />
      <aside className="drawer" role="dialog" aria-modal="true" aria-label={displayName}>
        <div className="drawer-hero">
          <div
            className="hero-backdrop"
            style={hasCover ? { backgroundImage: `url("${coverSrc}")` } : undefined}
          />

          <button
            type="button"
            className="drawer-refresh"
            onClick={() => refreshMeta.mutate()}
            disabled={refreshMeta.isPending}
            title="重新获取封面与简介（商店里没有就用资源站帖子里的）"
          >
            <RefreshCw size={15} className={cx(refreshMeta.isPending && 'animate-spin')} />
          </button>

          <button type="button" className="drawer-x" onClick={onClose} aria-label="关闭">
            <X size={16} />
          </button>

          <div className="hero-main">
            <div className="art hero-art" style={{ '--hue': hue } as React.CSSProperties}>
              <div className="art-id">
                <span>{prefix}</span>
                <strong>{digits}</strong>
              </div>
              {hasCover && (
                <img
                  src={coverSrc}
                  alt=""
                  onError={() => setImgFailed(true)}
                />
              )}
            </div>

            <div className="hero-meta">
              <h2>{displayName}</h2>
              {subTitle && (
                <p className="hero-sub" title={subTitle}>
                  {subTitle}
                </p>
              )}
              <div className="facts">
                {isInPan ? (
                  <span className="ok">已在网盘</span>
                ) : isQueued ? (
                  <span className="live">转存排队中</span>
                ) : (
                  <span>未入盘</span>
                )}
                {game.serial && <span className="num">{game.serial}</span>}
                <span>{game.platform || 'PS5'}</span>
                {game.region && REGION_NAMES[game.region] && <span>{REGION_NAMES[game.region]}</span>}
                {primaryFormat && <span>{primaryFormat}</span>}
                {panSize ? <span className="num">{bytes(panSize)}</span> : measure.isPending ? <span>统计大小…</span> : null}
              </div>
            </div>
          </div>
        </div>

        <div className="drawer-body">
          {/* 核心网盘操作区：加入网盘 / 退出网盘 */}
          <section className={cx('install-box', isInPan && 'in-pan')}>
            {isInPan ? (
              <div className="flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-[#5fd3a0]">
                    已在网盘{panSize ? ` · ${bytes(panSize)}` : measure.isPending ? ' · 正在统计大小…' : ''}
                  </div>
                  {!folders.length && !!game.pan_paths?.length && (
                    <div className="mt-0.5 break-all text-xs text-muted">
                      {game.pan_paths.map((p, i) => (
                        <span key={p}>
                          {i > 0 && '、'}
                          <Link
                            to={storageDirPath(p)}
                            className="font-mono text-[#7aa8ff] hover:underline"
                            title="在网盘页打开"
                          >
                            {p}
                          </Link>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  className="cta danger shrink-0"
                  disabled={busy}
                  onClick={() => onRemove()}
                >
                  <Trash2 size={15} />
                  退出网盘
                </button>
              </div>
            ) : isQueued ? (
              <div className="flex items-center justify-between gap-4">
                <div className="flex min-w-0 items-center gap-2 text-[13px] font-medium text-[#7aa8ff]">
                  <span className="size-2 rounded-full bg-[#4d8bff] pulse" />
                  正在排队转存…
                </div>
                <button
                  type="button"
                  className="cta ghost shrink-0"
                  disabled={busy}
                  onClick={onCancelTransfer}
                >
                  取消排队
                </button>
              </div>
            ) : knownBad && !game.links.some(l => l.status === 'available' && l.surl !== knownBad.surl) ? (
              <div className="flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-[14px] font-semibold text-[#ff8a7a]">
                    <AlertTriangle size={15} />
                    盘游标记过这份资源不能玩
                  </div>
                  <div className="mt-1 text-xs text-muted">
                    {reviewWhere(knownBad)}标记{reviewVerdict(knownBad)}。分享里的文件和那次一模一样，自动转存会跳过它
                  </div>
                </div>
                <button type="button" className="cta ghost shrink-0" disabled={busy} onClick={() => addPicked(true)}>
                  仍然加入
                </button>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-4">
                <div className="min-w-0 text-xs text-muted">
                  {[
                    game.links.length === 0 ? '暂无可用分享，可以试试重新采集' : multiFormat && '勾选要加入的格式',
                    quotaFree != null && `网盘剩余 ${bytes(quotaFree)}`,
                  ].filter(Boolean).join(' · ')}
                </div>
                <button
                  type="button"
                  className="cta shrink-0"
                  disabled={busy || game.links.length === 0 || (multiFormat && !!availableKey && !pickedFormats.size)}
                  onClick={() => addPicked()}
                >
                  <CloudDownload size={16} />
                  加入网盘
                </button>
              </div>
            )}
            {formats.length > 0 && (
              <FormatRows
                formats={formats}
                links={game.links}
                plans={game.plans}
                selectable={multiFormat && !isQueued && (!isInPan || !!availableKey)}
                picked={pickedFormats}
                onToggle={toggleFormat}
                onRemove={isInPan && multiFormat ? f => onRemove([f]) : null}
                onReanalyze={surl => reanalyze.mutate(surl)}
                busy={busy || reanalyze.isPending}
              />
            )}
            {isInPan && multiFormat && !!availableKey && (
              <div className="mt-2 flex justify-end">
                <button type="button" className="btn btn-sm" disabled={busy || !pickedFormats.size} onClick={() => addPicked()}>
                  <CloudDownload size={13} />
                  加入勾选的格式
                </button>
              </div>
            )}
            {isInPan && folders.length > 0 && (
              <PanFolders
                folders={folders}
                measuring={measure.isPending}
                error={measure.error}
                onRefresh={() => measure.mutate(true)}
              />
            )}
            <ErrorNote error={reanalyze.error} />
          </section>

          {!!game.reviews?.length && (
            <ReviewSection reviews={game.reviews} links={game.links} checking={checkReviews.isPending} checkErrors={checkReviews.data?.errors || []}
              onChanged={() => { detail.refetch(); onUpdated(); }} />
          )}
          {/* 游戏介绍与规格 */}
          {(Number(game.concept_id) > 0 || game.description) && (
            <section className="intro">
              <h3 className="intro-title">游戏介绍</h3>
              {game.description ? (
                <>
                  <p className={cx('intro-text', !introOpen && 'is-clamped')}>{game.description}</p>
                  {game.description.length > 160 && (
                    <button type="button" className="intro-more" onClick={() => setIntroOpen(v => !v)}>
                      {introOpen ? '收起' : '展开全部'}
                    </button>
                  )}
                  {game.description_source === 'site' && (
                    <p className="intro-source">PlayStation 商店里已经没有这款游戏的页面，介绍取自资源站帖子</p>
                  )}
                </>
              ) : game.meta_state === 'pending' || detail.isFetching || refreshMeta.isPending ? (
                <p className="intro-empty">正在获取游戏介绍…</p>
              ) : (
                <p className="intro-empty">
                  PlayStation 商店和资源站帖子里都没有这款游戏的介绍，可点右上角
                  <RefreshCw size={11} className="mx-1 inline align-[-1px]" />
                  重新获取。
                </p>
              )}

              {game.rating != null && (
                <div className="rating-box mb-3">
                  <div className="rating-score">
                    <strong>{game.rating.toFixed(2)}</strong>
                    <span>{(game.rating_count || 0).toLocaleString()} 人评分</span>
                  </div>
                  {game.rating_dist && (
                    <div className="rating-bars">
                      {game.rating_dist.map((pct, i) => (
                        <div key={i}>
                          <span>{5 - i}★</span>
                          <i><b style={{ width: `${pct}%` }} /></i>
                          <span className="text-right">{pct}%</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {!!(game.publisher || game.genres || game.release_date || game.screen_langs?.length) && (
                <dl className="specs">
                  {game.publisher && (
                    <div>
                      <dt>发行商</dt>
                      <dd>{game.publisher}</dd>
                    </div>
                  )}
                  {game.genres && (
                    <div>
                      <dt>类型</dt>
                      <dd>{game.genres}</dd>
                    </div>
                  )}
                  {game.release_date && (
                    <div>
                      <dt>发售日</dt>
                      <dd className="num">{game.release_date}</dd>
                    </div>
                  )}
                  {!!game.store_platforms?.length && (
                    <div>
                      <dt>平台</dt>
                      <dd>{game.store_platforms.join(' / ')}</dd>
                    </div>
                  )}
                  {game.edition && (
                    <div>
                      <dt>版本</dt>
                      <dd>{game.edition}{game.classification && game.classification !== 'FULL_GAME' ? `（${classLabel(game.classification)}）` : ''}</dd>
                    </div>
                  )}
                  {!!game.screen_langs?.length && (
                    <div>
                      <dt>字幕语言</dt>
                      <dd>{langLabels(game.screen_langs)}</dd>
                    </div>
                  )}
                  {!!game.spoken_langs?.length && (
                    <div>
                      <dt>语音语言</dt>
                      <dd>{langLabels(game.spoken_langs)}</dd>
                    </div>
                  )}
                  {game.players != null && (
                    <div>
                      <dt>本地玩家</dt>
                      <dd>{game.players > 1 ? `1–${game.players} 人` : '单人'}</dd>
                    </div>
                  )}
                  {(game.online_play || game.ps_plus_required || game.in_game_purchases) && (
                    <div>
                      <dt>联机与付费</dt>
                      <dd>
                        {[
                          game.online_play === 'REQUIRED' ? '需联网' : game.online_play === 'OPTIONAL' ? '可联机' : '',
                          game.ps_plus_required ? '联机需 PS Plus' : '',
                          game.in_game_purchases ? '含内购' : '',
                        ].filter(Boolean).join(' · ') || '—'}
                      </dd>
                    </div>
                  )}
                </dl>
              )}
            </section>
          )}

          {/* 百度网盘分享链接明细 */}
          <section className="space-y-2">
            <div className="flex items-center justify-between text-xs font-medium text-muted">
              <span>百度网盘资源链接（{game.links.length}）</span>
              <div className="flex items-center gap-3">
                <a
                  href={game.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 hover:text-white"
                >
                  <ExternalLink size={12} />
                  源站帖子 #{game.post_id}
                </a>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 hover:text-white"
                  onClick={onRecrawl}
                  disabled={busy}
                >
                  <Radar size={12} />
                  重新采集
                </button>
              </div>
            </div>

            {game.links.length === 0 ? (
              <div className="rounded-lg border border-line bg-[#131a27] p-4 text-center text-xs text-muted">
                该帖子尚未提取到百度网盘链接，可点击右上角「重新采集」尝试。
              </div>
            ) : (
              <div className="divide-y divide-line rounded-lg border border-line bg-[#131a27]">
                {game.links.map(l => {
                  const st = linkStatus(l.status);
                  const href = `https://pan.baidu.com/s/${l.surl}${l.pwd ? `?pwd=${l.pwd}` : ''}`;
                  const fmt = l.format ? FORMAT_LABELS[l.format] : null;
                  return (
                    <div key={l.surl} className="p-3 text-xs space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <a
                            href={href}
                            target="_blank"
                            rel="noreferrer"
                            className="font-mono text-[#7aa8ff] hover:underline truncate"
                          >
                            {l.surl}
                          </a>
                          {l.pwd && (
                            <span className="font-mono text-muted">
                              提取码: <strong className="text-ink">{l.pwd}</strong>
                            </span>
                          )}
                          <button
                            type="button"
                            className="text-muted hover:text-white"
                            title="复制分享链接与提取码"
                            onClick={() => {
                              navigator.clipboard.writeText(`${href} 提取码: ${l.pwd || ''}`);
                              setCopiedSurl(l.surl);
                              setTimeout(() => setCopiedSurl(null), 1500);
                            }}
                          >
                            {copiedSurl === l.surl ? <Check size={12} className="text-ok" /> : <Copy size={12} />}
                          </button>
                        </div>
                        <Chip cls={st.cls}>{st.label}</Chip>
                      </div>

                      {(fmt || l.remark) && (
                        <div className="flex flex-wrap items-center gap-1.5 text-muted">
                          {fmt && l.format !== 'unknown' && <Chip cls={fmt.cls}>{fmt.label}</Chip>}
                          {l.remark && <span className="break-all">{l.remark}</span>}
                        </div>
                      )}

                      {(() => {
                        const r = game.reviews?.find(x => x.surl === l.surl);
                        return r ? (
                          <div className={cx('text-[11px]', r.playable ? 'text-ok' : 'text-bad')}>
                            盘游评过这份：{reviewVerdict(r)}
                          </div>
                        ) : null;
                      })()}

                      <div className="flex items-center justify-between gap-2 pt-0.5 text-[11px] text-muted">
                        {(() => {
                          if (!l.transferred_at) {
                            return <span className="min-w-0 break-all">{l.last_error || ''}</span>;
                          }
                          const path =
                            l.dest_dir ||
                            ((l.status === 'saved' || l.status === 'exists') && game.pan_paths?.length === 1
                              ? game.pan_paths[0]
                              : null);
                          return (
                            <span className="min-w-0 break-all">
                              转存于 {dateTime(l.transferred_at)}
                              {path ? (
                                <>
                                  {' → '}
                                  <Link
                                    to={storageDirPath(path)}
                                    className="font-mono text-[#7aa8ff] hover:underline"
                                    title="在网盘页打开"
                                  >
                                    {path}
                                  </Link>
                                </>
                              ) : null}
                            </span>
                          );
                        })()}
                        <div className="flex shrink-0 items-center gap-1.5">
                          {l.status !== 'saved' && l.status !== 'exists' && (
                            <button
                              type="button"
                              className="btn btn-sm h-6! px-2! text-[11px]!"
                              disabled={busy}
                              title={l.status === 'bad' ? '盘游标记过这份资源不能玩，仍然转存它' : undefined}
                              onClick={() => onLinkAction('transfer', l.surl, l.status === 'bad' || undefined)}
                            >
                              {l.status === 'bad' ? '仍然转存' : '单独转存'}
                            </button>
                          )}
                          {l.status === 'skipped' ? (
                            <button
                              type="button"
                              className="btn btn-sm h-6! px-2! text-[11px]!"
                              disabled={busy}
                              onClick={() => onLinkAction('unskip', l.surl)}
                            >
                              <Undo2 size={10} />
                              取消跳过
                            </button>
                          ) : l.status !== 'saved' && l.status !== 'exists' ? (
                            <button
                              type="button"
                              className="btn btn-sm h-6! px-2! text-[11px]!"
                              disabled={busy}
                              onClick={() => onLinkAction('skip', l.surl)}
                            >
                              <SkipForward size={10} />
                              跳过
                            </button>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* 自定义名称编辑器 */}
          <details className="rounded-lg border border-line bg-[#131a27] px-3.5 py-2.5 text-xs">
            <summary className="cursor-pointer font-medium text-muted select-none hover:text-white">
              自定义显示名称
            </summary>
            <div className="mt-3 space-y-2.5">
              <div>
                <span className="mb-1 block text-muted">
                  显示名称（留空使用自动名称：{game.auto_name || game.cn_title}）
                </span>
                <input
                  className="field h-8! text-xs!"
                  value={customName}
                  placeholder={game.auto_name || ''}
                  onChange={e => setCustomName(e.target.value)}
                />
              </div>
              <div className="flex justify-end gap-2">
                {game.custom_name && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={renameMut.isPending}
                    onClick={() => {
                      setCustomName('');
                      renameMut.mutate('');
                    }}
                  >
                    恢复自动名称
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={renameMut.isPending}
                  onClick={() => renameMut.mutate(customName)}
                >
                  保存名称
                </button>
              </div>
            </div>
          </details>
        </div>
      </aside>
    </>
  );
}

function PanFolders({
  folders,
  measuring,
  error,
  onRefresh,
}: {
  folders: PanFolder[];
  measuring: boolean;
  error: unknown;
  onRefresh: () => void;
}) {
  const scannedAt = folders.map(f => f.scanned_at).filter(Boolean).sort()[0];
  return (
    <div className="mt-3 border-t border-[#5fd3a0]/20 pt-2.5 text-xs">
      <div className="mb-1.5 flex items-center justify-between text-muted">
        <span>网盘文件夹{scannedAt && !measuring ? ` · 统计于 ${dateTime(scannedAt)}` : ''}</span>
        <button
          type="button"
          className="inline-flex items-center gap-1 hover:text-white disabled:opacity-50"
          onClick={onRefresh}
          disabled={measuring}
          title="重新统计文件夹大小"
        >
          <RefreshCw size={11} className={cx(measuring && 'animate-spin')} />
          {measuring ? '统计中' : '重新统计'}
        </button>
      </div>
      <div className="space-y-1">
        {folders.map(f => {
          const openPath = f.isdir === false ? f.path.replace(/\/[^/]+$/, '') || '/' : f.path;
          return (
            <div key={f.path} className="flex items-center gap-1.5" title={f.path}>
              {f.isdir === false ? <File size={13} className="shrink-0 text-muted" /> : <Folder size={13} className="shrink-0 text-[#4d8bff]" />}
              {f.isdir == null ? (
                <span className="min-w-0 truncate font-mono text-ink">{f.name}</span>
              ) : (
                <Link
                  to={storageDirPath(openPath)}
                  className="min-w-0 truncate font-mono text-[#7aa8ff] hover:underline"
                  title={`在网盘页打开 ${openPath}`}
                >
                  {f.name}
                </Link>
              )}
              {f.isdir && f.files != null && <span className="num shrink-0 text-muted">{f.files} 个文件</span>}
              <span className="num ml-auto shrink-0 text-ink">
                {f.size != null ? bytes(f.size) : f.isdir == null ? '网盘里没找到' : measuring ? '统计中…' : '—'}
              </span>
            </div>
          );
        })}
      </div>
      <ErrorNote error={error} />
    </div>
  );
}

const MATCH_LABEL: Record<GameReview['match'], string> = {
  this: '就是这里的资源',
  other: '另一份资源',
  unknown: '同一个游戏',
};

function reviewTag(r: GameReview, links: GameLink[]): { label: string; title: string } {
  if (r.match !== 'this') return { label: r.match === 'other' ? '另一份' : '同游戏', title: MATCH_LABEL[r.match] };
  const fmt = links.find(l => l.surl === r.surl)?.format;
  const label = fmt && fmt !== 'unknown' ? FORMAT_LABELS[fmt]?.label : null;
  return { label: label || '这份', title: `${MATCH_LABEL.this}${label ? `（${label}）` : ''}` };
}

// 编排用到的文件：每层一行（分卷多时只写首尾），要放进游戏目录的文件，最后一行小字是第几版、哪个模型
function PlanFiles({ lp }: { lp: LinkPlan }) {
  const p = lp.plan!;
  const files = (list: PlanFile[]) => {
    const size = bytes(list.reduce((n, f) => n + (f.size || 0), 0));
    return list.length > 2 ? `${list[0].path} … ${list[list.length - 1].path}（${list.length} 卷 ${size}）` : `${list.map(f => f.path).join('、')}（${size}）`;
  };
  const firmware = (f?: { min?: number; max?: number }) =>
    !f ? '' : f.min && f.max ? (f.min === f.max ? `${f.min}.xx` : `${f.min}.xx–${f.max}.xx`) : f.max ? `${f.max}.xx 及以下` : `${f.min}.xx 及以上`;
  const pkgRole: Record<string, string> = { patch: '补丁', dlc: 'DLC', backport: '放进 backports' };
  return (
    <div className="space-y-1 text-[11px] leading-relaxed">
      {p.layers.map((l, i) => (
        <div key={i} className="flex gap-2">
          <span className="shrink-0 text-muted">
            {i === 0 ? '主游戏' : l.name || `补丁 ${i}`}
            {p.kind === 'pkg' && i > 0 && pkgRole[l.role] && <span className="ml-1">（{pkgRole[l.role]}）</span>}
            {l.firmware && <span className="ml-1 text-warn">（仅 {firmware(l.firmware)} 固件装）</span>}
            {l.console && <span className="ml-1 text-warn">（仅 {l.console === 'pro' ? 'PS5 Pro' : '普通版 PS5'} 装）</span>}
          </span>
          <span className="min-w-0 break-all font-mono text-ink-2">{files(l.files)}</span>
        </div>
      ))}
      {p.copies.map((c, i) => (
        <div key={`c${i}`} className="flex gap-2">
          <span className="shrink-0 text-muted">放文件</span>
          <span className="min-w-0 break-all font-mono text-ink-2">{c.from.path} → {c.to}</span>
        </div>
      ))}
      {(p.packages || []).map((f, i) => (
        <div key={`p${i}`} className="flex gap-2">
          <span className="shrink-0 text-muted">主机上装</span>
          <span className="min-w-0 break-all font-mono text-ink-2">{f.path}（{bytes(f.size)}）</span>
        </div>
      ))}
      <div className="text-muted">
        第 {p.rev} 版 · {p.model} · {dateTime(new Date(p.at * 1000).toISOString())}
        {lp.status === 'failed' && lp.error && ` · 上次重排失败：${lp.error}`}
      </div>
    </div>
  );
}

// 网盘页「最近分析的」列表里展开看的一份编排：文件加上要提醒的步骤
export function PlanSummary({ lp }: { lp: LinkPlan }) {
  if (!lp.plan) {
    return <div className="text-xs text-muted">{lp.status === 'failed' ? <span className="text-warn">没排出来：{lp.error || '原因不明'}</span> : '等着分析…'}</div>;
  }
  return (
    <div className="space-y-1.5">
      {lp.plan.notes.map((n, i) => <div key={i} className="text-xs text-warn">{n}</div>)}
      <PlanFiles lp={lp} />
    </div>
  );
}

// 改、删评价：盘架写自己的那份评价文件，时间比原来的晚，各台盘游同步后都跟着变
function ReviewSection({ reviews, links, checking, checkErrors, onChanged }: { reviews: GameReview[]; links: GameLink[]; checking: boolean; checkErrors: string[]; onChanged: () => void }) {
  const unknown = reviews.some(r => r.match === 'unknown');
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState({ playable: true, note: '' });
  const save = useMutation({
    mutationFn: (fingerprint: string) => api.post('/reviews/edit', { fingerprint, ...draft }),
    onSuccess: () => { setEditing(null); onChanged(); },
  });
  const remove = useMutation({
    mutationFn: (fingerprint: string) => api.post('/reviews/remove', { fingerprint }),
    onSuccess: onChanged,
  });
  const busy = save.isPending || remove.isPending;
  return (
    <section className="intro">
      <h3 className="intro-title">盘游评价</h3>
      <div className="space-y-1.5">
        {reviews.map(r => {
          const tag = reviewTag(r, links);
          const detail = [r.note, r.firmware && `固件 ${r.firmware}`, r.match !== 'this' && r.name && `评的是「${r.name}」`].filter(Boolean).join(' · ');
          return (
            <div key={r.fingerprint}>
              <div
                className={cx('review-item flex items-center gap-2', r.playable ? 'ok' : 'bad', r.match === 'other' && 'other')}
                title={[`${r.playable ? '能正常玩' : '不能玩'}（${tag.title}）`, detail, reviewWhere(r)].filter(Boolean).join('\n')}
              >
                <strong className="shrink-0">{r.playable ? '能玩' : '不能玩'}</strong>
                <span className="review-match shrink-0">{tag.label}</span>
                <span className="min-w-0 flex-1 truncate text-xs text-[#c3ccdb]">{detail}</span>
                <span className="shrink-0 text-[11px] text-muted">
                  {r.device || '盘游'} {new Date(r.at * 1000).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })}
                </span>
                <button type="button" className="shrink-0 text-muted hover:text-ink disabled:opacity-40" title="修改这条评价" disabled={busy}
                  onClick={() => { setDraft({ playable: r.playable, note: r.note || '' }); setEditing(editing === r.fingerprint ? null : r.fingerprint); }}>
                  <Pencil size={13} />
                </button>
                <button type="button" className="shrink-0 text-muted hover:text-bad disabled:opacity-40" title="删除这条评价" disabled={busy}
                  onClick={() => { if (window.confirm('删除这条评价？各台盘游同步后也会删掉。')) remove.mutate(r.fingerprint); }}>
                  <Trash2 size={13} />
                </button>
              </div>
              {editing === r.fingerprint && (
                <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[13px]">
                  <button type="button" className={cx('btn btn-sm', draft.playable && 'btn-primary')} onClick={() => setDraft(d => ({ ...d, playable: true }))}>能玩</button>
                  <button type="button" className={cx('btn btn-sm', !draft.playable && 'btn-danger')} onClick={() => setDraft(d => ({ ...d, playable: false }))}>不能玩</button>
                  <input className="field min-w-0 flex-1" maxLength={300} placeholder="一句话说明（可不填）" value={draft.note}
                    onChange={e => setDraft(d => ({ ...d, note: e.target.value }))} />
                  <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => save.mutate(r.fingerprint)}>保存</button>
                  <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setEditing(null)}>取消</button>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <ErrorNote error={save.error || remove.error} />
      {unknown && (
        <p className="intro-empty">
          {checking
            ? '正在核对分享里的文件，看是不是评过的那份…'
            : checkErrors.length
              ? `没能列出分享里的文件，暂时认不出是不是评过的那份（${checkErrors[0]}）`
              : '评价里没有记分卷信息，认不出是不是这份资源；在盘游里打开一次这个游戏的详情就会补上'}
        </p>
      )}
    </section>
  );
}

export function RemoveDialog({
  sourceId,
  postIds,
  formats,
  onClose,
  onDone,
}: {
  sourceId: string;
  postIds: string[];
  /** 只退出这些格式（删游戏目录下对应的格式子目录），不给是整个游戏 */
  formats?: GameFormat[];
  onClose: () => void;
  onDone: (msg: string) => void;
}) {
  const preview = useQuery({
    queryKey: ['remove-preview', sourceId, postIds, formats],
    queryFn: () =>
      api.post<{ games: RemovalPreview[] }>('/games/remove-preview', {
        source_id: sourceId,
        post_ids: postIds,
        formats,
      }),
    gcTime: 0,
    staleTime: 0,
  });

  const list = preview.data?.games || [];
  const found = list.filter(g => g.targets.length > 0);
  const missing = list.filter(g => g.missing);
  const skipped = list.length - found.length - missing.length;
  const totalBytes = found.reduce(
    (s, g) => s + g.targets.reduce((t, x) => t + (x.size || 0), 0),
    0
  );
  const unknownSize = found.some(g => g.targets.some(t => t.size == null));

  const run = useMutation({
    mutationFn: (resetOnly: boolean) =>
      api.post<{ job?: Job; reset?: number }>('/games/remove', {
        source_id: sourceId,
        post_ids: resetOnly ? postIds : [...found, ...missing].map(g => g.post_id),
        reset_only: resetOnly,
        formats,
      }),
    onSuccess: (r, resetOnly) => {
      if (resetOnly) {
        onDone(`已将 ${r.reset || postIds.length} 款游戏标记回「未入盘」`);
      } else if (r.job) {
        onDone(
          `退出网盘任务 #${r.job.id} 已启动，网盘文件将移入百度网盘回收站（要求安全验证时移到 /盘游/待删除），游戏恢复为暗色「未入盘」状态`
        );
      } else {
        onDone('已退出网盘并恢复为「未入盘」状态');
      }
    },
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={formats?.length ? `退出网盘：只退出 ${formats.map(f => FORMAT_LABELS[f].label).join('、')}` : '退出网盘（释放网盘空间）'}
      width="max-w-2xl"
      footer={
        <>
          <button className="btn" onClick={onClose}>
            取消
          </button>
          {preview.error && (
            <button
              className="btn btn-danger"
              disabled={run.isPending}
              onClick={() => run.mutate(true)}
            >
              仅重置为「未入盘」状态
            </button>
          )}
          <button
            className="btn btn-danger bg-[#ff8a7a]! text-[#131a27]! font-semibold!"
            disabled={!(found.length + missing.length) || run.isPending}
            onClick={() => run.mutate(false)}
          >
            <Trash2 size={14} />
            {found.length > 0 && (
              <>
                确认从网盘删除 {found.length} 款游戏
                {totalBytes > 0 && `（释放约 ${bytes(totalBytes)}${unknownSize ? '+' : ''}）`}
              </>
            )}
            {found.length > 0 && missing.length > 0 && '，'}
            {missing.length > 0 && `${found.length ? '' : '将 '}${missing.length} 款恢复为未入盘`}
          </button>
        </>
      }
    >
      {preview.isLoading && (
        <div className="py-8 text-center text-muted">
          正在扫描百度网盘目录，定位这些游戏的文件夹与占用空间…
        </div>
      )}
      <ErrorNote error={preview.error || run.error} />
      {preview.data && (
        <div className="space-y-3 text-[13px]">
          <p className="text-muted">
            按游戏编号（Title ID）在网盘目录中找到以下文件夹。确认后将从网盘删除并移入百度网盘回收站；游戏本身仍保留在封面墙上并变为
            <strong className="text-ink">暗色（未入盘）</strong>，以后随时可以再次加入网盘。
            如果百度要求安全验证、不能直接删除，会改为移到网盘的 <span className="font-mono">/盘游/待删除</span>，需要你在百度网盘 App 里清空它才会释放空间。
          </p>
          <div className="max-h-[48vh] space-y-2 overflow-auto pr-1">
            {list.map(g => (
              <div key={g.post_id} className="rounded-lg border border-line bg-[#131a27] p-3">
                <div className="flex items-baseline gap-2">
                  <span className="font-medium text-ink">{g.title || `#${g.post_id}`}</span>
                  {g.serial && <span className="num font-mono text-xs text-muted">{g.serial}</span>}
                </div>
                {g.targets.map(t => (
                  <div key={t.path} className="mt-1.5 flex items-center gap-1.5 text-xs text-muted">
                    {t.isdir ? <Folder size={13} className="text-[#4d8bff]" /> : <File size={13} />}
                    <span className="truncate font-mono">{t.path}</span>
                    <span className="num ml-auto shrink-0 text-ink">
                      {t.size != null ? bytes(t.size) : '大小待统计'}
                    </span>
                  </div>
                ))}
                {g.problem && (
                  <div
                    className={cx(
                      'mt-1.5 flex items-center gap-1.5 text-xs',
                      g.missing ? 'text-muted' : 'text-warn'
                    )}
                  >
                    <AlertTriangle size={13} className="shrink-0" />
                    <span>{g.problem}</span>
                  </div>
                )}
              </div>
            ))}
          </div>
          {missing.length > 0 && (
            <p className="text-xs text-muted">
              注：有 {missing.length} 款游戏在网盘目录中未找到对应文件夹（可能已被手动清理），确认后将直接把状态恢复为「未入盘」。
            </p>
          )}
          {skipped > 0 && (
            <p className="text-xs text-warn">
              有 {skipped} 款游戏无法自动匹配网盘目录，请根据上方提示检查。
            </p>
          )}
        </div>
      )}
    </Modal>
  );
}
