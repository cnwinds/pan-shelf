export class ApiError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch('/api' + path, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  const data = text ? JSON.parse(text) : null;
  if (!r.ok) throw new ApiError(data?.error || `请求失败（HTTP ${r.status}）`, r.status);
  return data as T;
}

export const api = {
  get: <T>(p: string) => request<T>('GET', p),
  post: <T>(p: string, body: unknown = {}) => request<T>('POST', p, body),
  put: <T>(p: string, body: unknown) => request<T>('PUT', p, body),
  del: <T>(p: string) => request<T>('DELETE', p),
};

// ---------- 类型 ----------
export type JobStatus = 'queued' | 'running' | 'paused' | 'done' | 'failed' | 'cancelled' | 'interrupted';
export type JobType = 'crawl' | 'transfer' | 'du' | 'probe' | 'dedupe' | 'remove';

export interface Progress {
  phase?: string; done?: number; total?: number; current?: string | null;
  rate?: number | null; eta_sec?: number | null; pause_reason?: string | null;
  page?: number; pages?: number;
  counters?: Record<string, number>; counts?: Record<string, number>;
  stats?: Record<string, number>;
  quota?: Quota; free?: number | null;
}

export interface Job {
  id: number; type: JobType; source_id: string | null; params: Record<string, any>;
  status: JobStatus; trigger: string; progress: Progress; summary: Record<string, any> | null;
  error: string | null; created_at: string; started_at: string | null; finished_at: string | null;
  label: string; lane: string;
}

export interface LogLine { id: number; ts: string; level: 'info' | 'warn' | 'error'; msg: string; job_id?: number }

export interface SourceStats {
  posts: { total: number; pending: number; done: number; no_link: number; failed: number };
  links: { total: number; pending: number; available: number; saved: number; exists: number; invalid: number; skipped: number; failed: number };
  games: { in_pan: number; available: number; with_links: number };
}

export interface RemovalPreview {
  post_id: string; title: string | null; serial: string | null; problem: string | null; missing?: boolean;
  targets: { path: string; name: string; isdir: boolean; size: number | null }[];
}

export interface Source {
  id: string; name: string; adapter: string; base_url: string; category_path: string; dest_dir: string;
  enabled: boolean; options: Record<string, string>; created_at: string; stats?: SourceStats;
}

export interface Quota { total: number; used: number; free: number; error?: string }

export interface SiteHealth { source_id: string; base_url: string; host: string; ok_at: string | null; fail_streak: number; blocked: boolean; last_error: string | null; checked_at: string | null }

export interface AppEvent { id: number; ts: string; kind: string; level: 'info' | 'success' | 'warn' | 'error'; title: string; body: string | null; read: number }

export interface Overview {
  sources: Source[]; active_jobs: Job[]; sites: SiteHealth[]; next_runs: string[]; schedule_enabled: boolean;
  unread_events: number; recent_events: AppEvent[];
  last_done: Record<string, { id: number; source_id: string | null; finished_at: string; status: JobStatus; summary: Record<string, number> | null } | null>;
}

export interface Account {
  transfer_login: { ok: boolean; uid?: string; name?: string };
  quota: Quota; user: { name: string; avatar: string; vip_type: number } | null;
  checked_at: string; login: LoginState;
}
export interface LoginState {
  status: 'idle' | 'starting' | 'waiting' | 'scanned' | 'success' | 'failed' | 'cancelled';
  message: string;
  at: string | null;
  qrcode_url?: string;
  expires_at?: string;
}
export type PanState = 'in_pan' | 'queued' | 'available' | 'bad' | 'pending_detail' | 'failed' | 'no_link';

/** 网盘里每种格式放在游戏编号目录下的 @folder / @pkg / @zstd / @exfat / @other，盘游安装时按它让你选格式 */
export type GameFormat = 'folder' | 'pkg' | 'zstd' | 'exfat' | 'unknown';
/** 一种格式的状态：in_pan 已在网盘，queued 排队转存，available 可加入，bad 盘游说不能玩，failed 转存失败，none 没有能用的链接 */
export interface FormatState { format: GameFormat; state: 'in_pan' | 'queued' | 'available' | 'bad' | 'failed' | 'none'; surl: string; version: string | null; firmware: string | null }

export interface GameLink { surl: string; pwd: string; status: string; attempts: number; last_error: string | null; dest_dir: string | null; transferred_at: string | null; remark: string | null; format: 'folder' | 'zstd' | 'exfat' | 'pkg' | 'unknown' | null; files_at?: string | null; allow_bad?: number; share_size?: number | null }

/** 盘游里的一条评价。at 是秒级时间戳，device 是评价所在设备（「PS5」「电脑 XXX」） */
export interface Review {
  fingerprint: string;
  playable: boolean;
  note: string;
  firmware: string;
  at: number;
  device: string;
  name: string | null;
  /** 盘游评价时装的格式（exfat / folder …）；旧评价没记时按对得上的那条链接补，都没有为空 */
  format?: string | null;
}
/** exact：这个游戏的某条分享就是评过的那份；否则只是同一个编号评过 */
export interface ReviewBrief extends Review { exact: boolean }
/** match：this 就是这条分享（surl）；other 分享都核对过，不是评过的那份；unknown 还没核对 */
export interface GameReview extends Review { match: 'this' | 'other' | 'unknown'; surl?: string }
export interface ReviewStatus {
  at: string | null;
  error: string | null;
  total: number;
  bad: number;
  devices: { id: string; name: string; count: number; bad: number }[];
}
export interface PlanFile { path: string; size: number; md5: string }
export interface InstallPlan {
  rev: number; model: string; at: number; size: number;
  /** pkg：fPKG 资源，盘游调主机的安装接口装各层的 PKG；没有时是解压到游戏目录的资源 */
  kind?: 'pkg';
  /** firmware：只适用于这些主机固件主版本的补丁（backport），盘游按主机固件跳过不适用的。
   *  fPKG 编排里 role 是 main / patch / dlc / backport（放进 backports 目录的文件），console 是只给普通版或 Pro 版主机装的层 */
  layers: { role: string; name: string; files: PlanFile[]; firmware?: { min?: number; max?: number }; console?: 'standard' | 'pro' }[];
  copies: { from: PlanFile; to: string }[];
  /** 盘游装好游戏后在主机上安装的激活、解锁包；旧编排没有 */
  packages?: PlanFile[];
  notes: string[];
}
export interface LinkPlan {
  surl: string; rev: number; status: 'ok' | 'failed' | 'queued'; plan: InstallPlan | null;
  error: string | null; model: string | null; analyzed_at: string | null;
}
export interface RecentPlan extends LinkPlan { format: GameFormat | null; source_id: string; post_id: string; title: string }
export interface PanplayLibraryStatus {
  publish: { path: string; running: boolean; at?: string; checked_at?: string; count?: number; error?: string | null };
  links: { running: boolean; at: string | null; checked: number; dead: number; error: string | null; total: number; checked_total: number; dead_total: number };
  plans: { ready: boolean; running: boolean; current: string | null; at: string | null; error: string | null; ok: number; failed: number; queued: number; total: number; recent_errors: { surl: string; error: string; analyzed_at: string }[] };
  feedback: { at: string | null; error: string | null; received: number };
}
export interface InPanBadGame { serial: string; path: string; size: number; post_id: string | null; title: string; review: Review }
export interface BlockedAdd { post_id: string; title: string; review: Review }
export interface Game {
  source_id: string;
  post_id: string;
  url: string;
  title: string | null;
  serial: string | null;
  status: string;
  fail_count: number;
  last_error: string | null;
  discovered_at: string;
  crawled_at: string | null;
  links: GameLink[];
  // Enriched catalog & store metadata fields
  concept_id?: number;
  platform?: 'PS5' | 'PS4' | string;
  region?: string;
  display_name?: string;
  auto_name?: string;
  custom_name?: string;
  cn_title?: string;
  en_title?: string;
  store_name?: string;
  catalog_name?: string;
  cover_url?: string;
  has_cached_cover?: boolean;
  publisher?: string;
  genres?: string;
  release_date?: string;
  description?: string;
  /** store：PlayStation 商店；site：资源站帖子（商店页下架了） */
  description_source?: 'store' | 'site' | '';
  rating?: number | null;
  rating_count?: number | null;
  /** 5 星到 1 星各自的百分比 */
  rating_dist?: number[] | null;
  screen_langs?: string[];
  spoken_langs?: string[];
  has_cn_sub?: boolean;
  has_cn_voice?: boolean;
  store_platforms?: string[];
  players?: number | null;
  online_play?: string;
  ps_plus_required?: boolean;
  in_game_purchases?: boolean;
  classification?: string;
  edition?: string;
  meta_state?: 'ready' | 'pending' | 'missing';
  pan_state?: PanState;
  pan_size?: number | null;
  /** 没入盘时按文件夹、fPKG、ZSTD、exFAT、未标注的顺序取第一种的分享大小，没列过分享时为空 */
  share_size?: number | null;
  pan_paths?: string[];
  pan_folders?: PanFolder[];
  formats?: FormatState[];
  review?: ReviewBrief | null;
  reviews?: GameReview[];
  reviews_checked?: boolean;
  /** surl → 安装编排（盘游 ADR 0012），只在详情里有 */
  plans?: Record<string, LinkPlan>;
}

/** 游戏在网盘里的一项（一般是编号目录）。size 为 null 表示还没统计过 */
export interface PanFolder {
  path: string;
  name: string;
  isdir: boolean | null;
  size: number | null;
  files: number | null;
  scanned_at: string | null;
  /** 游戏目录按格式分了子目录时，这一项是哪种格式 */
  format?: GameFormat | null;
}

/** 自制程序（盘游 docs/adr/0016）：网盘里的文件夹程序，没有分享链接 */
export interface Homebrew {
  serial: string;
  name: string;
  version: string;
  description: string;
  size: number;
  /** <转存目录>/<编号>/@folder */
  pan_dir: string;
  added_at: string;
  updated_at: string;
  /** 图标是否已传到网盘 /盘游/封面，没传上时发布资源库会补传 */
  cover_uploaded: boolean;
  icon_url: string;
}

/** 读网盘目录里的 param.json、icon0.png 的结果。found 为 false 时要用户把文件拖进来 */
export interface HomebrewInspect {
  path: string;
  found: boolean;
  serial: string;
  name: string;
  version: string;
  size: number;
  icon_b64: string | null;
  archives: string[];
  warnings: string[];
  /** 编号不合格、或和已有的重复时的说明 */
  serial_error: string | null;
}

export interface StorageEntry { name: string; isdir: boolean; size: number; path: string }

export interface Settings {
  crawl: { detail_interval_sec: number; jitter_sec: number; list_pages_default: number; list_pages_max: number; stop_after_empty_pages: number; timeout_sec: number; retries: number; backlog_per_run: number; max_detail_failures: number; block_threshold: number };
  transfer: { auto: boolean; interval_ms: number; timeout_sec: number; reserve_gb: number; quota_check_every: number; max_per_run: number; follow_crawl: boolean; pick_one: boolean };
  normalize: { serial_prefixes: string; op_interval_ms: number };
  schedule: { enabled: boolean; times: string[]; steps: string[]; probe_enabled: boolean; probe_interval_min: number };
  notify: { toast: boolean; webhook_url: string; webhook_format: string; on: Record<string, boolean> };
  llm: { enabled: boolean; base_url: string; api_key: string; model: string; interval_sec: number };
  server: { port: number };
}

export interface DuRow {
  path: string; parent: string; name: string; is_dir: number;
  size: number | null; files: number | null; dirs: number; fails: number; scanned_at: string;
}
export interface DuListing {
  path: string; rows: DuRow[]; total: number; scanned_at: string;
  /** 没有用量缓存，内容是当场从网盘列出来的 */
  live?: boolean;
  /** 网盘里没有这个目录 */
  missing?: boolean;
  /** 用量里有这条，但这一层还没扫出子项（或刚列目录失败） */
  unscanned?: boolean;
}
