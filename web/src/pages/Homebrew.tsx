import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ImagePlus, Pencil, Plus, RefreshCw, Trash2, Upload, X } from 'lucide-react';
import { api, type Homebrew, type HomebrewInspect, type Source } from '../lib/api';
import { iconSrc, parseParam, readFileBase64, readFileText, type ParamInfo } from '../lib/homebrew';
import { bytes, dateTime, hueFrom, storageDirPath } from '../lib/format';
import { Dropdown } from '../components/Dropdown';
import { DirPicker } from '../components/DirPicker';
import { Empty, ErrorNote, Field, Modal, cx } from '../components/ui';

// 游戏库来源下拉里固定多出来的一项。真正的来源编号不会带下划线
export const HOMEBREW_SOURCE = '__homebrew__';
const MAX_ICON = 4 * 1024 ** 2;

export function SourcePicker({ sources, value, onChange }: { sources: Source[]; value: string; onChange: (id: string) => void }) {
  return (
    <Dropdown
      className="dropdown-field"
      value={value}
      onChange={onChange}
      options={[...sources.map(s => ({ value: s.id, label: s.name })), { value: HOMEBREW_SOURCE, label: '自制程序' }]}
      ariaLabel="选择来源"
    />
  );
}

const splitSerial = (serial: string): [string, string] => [serial.slice(0, 4), serial.slice(4)];

type Dialog = { kind: 'add' } | { kind: 'update' | 'edit' | 'delete'; row: Homebrew };

export function HomebrewLibrary({ sourcePicker }: { sourcePicker: ReactNode }) {
  const [sp] = useSearchParams();
  const q = (sp.get('q') || '').trim().toLowerCase();
  const list = useQuery({ queryKey: ['homebrew'], queryFn: () => api.get<{ rows: Homebrew[] }>('/homebrew') });
  const [activeSerial, setActiveSerial] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const all = list.data?.rows || [];
  const rows = q ? all.filter(h => h.name.toLowerCase().includes(q) || h.serial.toLowerCase().includes(q)) : all;
  const active = all.find(h => h.serial === activeSerial) || null;

  return (
    <>
      <div className="library-toolbar">
        <div className="toolbar-group">
          <h1 className="library-title">
            自制程序 {list.data && <span className="count">{rows.length}</span>}
          </h1>
          {sourcePicker}
        </div>
        <div className="toolbar-group">
          <button type="button" className="btn btn-sm btn-primary toolbar-btn" onClick={() => setDialog({ kind: 'add' })}>
            <Plus size={14} />
            添加自制程序
          </button>
        </div>
      </div>

      {notice && (
        <div className="mb-4 flex items-center justify-between rounded-lg border border-[#5fd3a0]/30 bg-[#5fd3a0]/10 px-4 py-2.5 text-[13px] text-[#5fd3a0]">
          <span>{notice}</span>
          <button className="text-xs underline opacity-80 hover:opacity-100" onClick={() => setNotice(null)}>知道了</button>
        </div>
      )}
      <ErrorNote error={list.error} />

      {rows.length === 0 && !list.isPending ? (
        <div className="panel py-16">
          <Empty title={q ? '没有找到匹配的自制程序' : '还没有自制程序'}>
            {q ? '试试更换搜索关键词或清空顶部搜索框。' : '把用工具生成的程序传到网盘，点右上角「添加自制程序」选它所在的目录。'}
          </Empty>
        </div>
      ) : (
        <div className="shelf" role="list">
          {rows.map(h => <HomebrewTile key={h.serial} row={h} onOpen={() => setActiveSerial(h.serial)} />)}
        </div>
      )}

      {active && (
        <HomebrewDrawer
          row={active}
          escapable={!dialog}
          onClose={() => setActiveSerial(null)}
          onEdit={() => setDialog({ kind: 'edit', row: active })}
          onUpdate={() => setDialog({ kind: 'update', row: active })}
          onDelete={() => setDialog({ kind: 'delete', row: active })}
        />
      )}

      {dialog && (dialog.kind === 'add' || dialog.kind === 'update') && (
        <AddDialog
          current={dialog.kind === 'update' ? dialog.row : null}
          onClose={() => setDialog(null)}
          onDone={msg => { setDialog(null); setNotice(msg); }}
        />
      )}
      {dialog?.kind === 'edit' && (
        <EditDialog row={dialog.row} onClose={() => setDialog(null)} onDone={() => setDialog(null)} />
      )}
      {dialog?.kind === 'delete' && (
        <DeleteDialog
          row={dialog.row}
          onClose={() => setDialog(null)}
          onDone={msg => { setDialog(null); setActiveSerial(null); setNotice(msg); }}
        />
      )}
    </>
  );
}

function HomebrewTile({ row, onOpen }: { row: Homebrew; onOpen: () => void }) {
  const [imgFailed, setImgFailed] = useState(false);
  useEffect(() => setImgFailed(false), [row.icon_url]);
  const [prefix, digits] = splitSerial(row.serial);
  return (
    <div
      role="listitem"
      tabIndex={0}
      className="tile is-in-pan"
      onClick={onOpen}
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen();
        }
      }}
    >
      <div className="art" style={{ '--hue': hueFrom(row.serial) } as CSSProperties}>
        <div className="art-id">
          <span>{prefix}</span>
          <strong>{digits}</strong>
        </div>
        {row.icon_url && !imgFailed && <img src={row.icon_url} alt="" loading="lazy" onError={() => setImgFailed(true)} />}
        <span className="corner done" title="已在网盘">{bytes(row.size)}</span>
      </div>
      <div className="tile-name" title={row.name}>{row.name}</div>
      <div className="tile-sub">
        <span className="plat" title="用户自己传到网盘的自制程序">自制</span>
        <span className="num">{row.serial}</span>
        {row.version && <span className="num ml-auto truncate" title={`版本 ${row.version}`}>{row.version}</span>}
      </div>
    </div>
  );
}

function HomebrewDrawer({ row, escapable, onClose, onEdit, onUpdate, onDelete }: {
  row: Homebrew;
  escapable: boolean;
  onClose: () => void;
  onEdit: () => void;
  onUpdate: () => void;
  onDelete: () => void;
}) {
  useEffect(() => {
    if (!escapable) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [escapable, onClose]);

  const [imgFailed, setImgFailed] = useState(false);
  useEffect(() => setImgFailed(false), [row.icon_url]);
  const hasIcon = !!row.icon_url && !imgFailed;
  const [prefix, digits] = splitSerial(row.serial);

  return (
    <>
      <div className="drawer-backdrop" onClick={onClose} />
      <aside className="drawer" role="dialog" aria-modal="true" aria-label={row.name}>
        <div className="drawer-hero">
          <div className="hero-backdrop" style={hasIcon ? { backgroundImage: `url("${row.icon_url}")` } : undefined} />
          <button type="button" className="drawer-x" onClick={onClose} aria-label="关闭"><X size={16} /></button>
          <div className="hero-main">
            <div className="art hero-art" style={{ '--hue': hueFrom(row.serial) } as CSSProperties}>
              <div className="art-id">
                <span>{prefix}</span>
                <strong>{digits}</strong>
              </div>
              {hasIcon && <img src={row.icon_url} alt="" onError={() => setImgFailed(true)} />}
            </div>
            <div className="hero-meta">
              <h2>{row.name}</h2>
              <div className="facts">
                <span className="ok">自制</span>
                <span className="num">{row.serial}</span>
                {row.version && <span className="num">{row.version}</span>}
                <span className="num">{bytes(row.size)}</span>
              </div>
            </div>
          </div>
        </div>

        <div className="drawer-body">
          <section className="install-box in-pan">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-[#5fd3a0]">已在网盘 · {bytes(row.size)}</div>
              <div className="mt-0.5 break-all text-xs text-muted">
                <Link to={storageDirPath(row.pan_dir)} className="font-mono text-[#7aa8ff] hover:underline" title="在网盘页打开">{row.pan_dir}</Link>
              </div>
              {!row.cover_uploaded && row.icon_url && (
                <div className="mt-1 text-xs text-muted">图标还没传到网盘，下次发布资源库时会补传。</div>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn btn-sm" onClick={onEdit}><Pencil size={13} />编辑</button>
              <button type="button" className="btn btn-sm" onClick={onUpdate} title="工具重新生成了新版本：选新目录替换网盘里的内容">
                <RefreshCw size={13} />更新
              </button>
              <button type="button" className="btn btn-sm btn-danger ml-auto" onClick={onDelete}><Trash2 size={13} />删除</button>
            </div>
          </section>

          <section className="intro">
            <h3 className="intro-title">简介</h3>
            {row.description
              ? <p className="intro-text">{row.description}</p>
              : <p className="intro-empty">没有简介，可以点「编辑」补上。</p>}
          </section>

          <dl className="specs">
            <div><dt>编号</dt><dd className="num">{row.serial}</dd></div>
            <div><dt>版本</dt><dd className="num">{row.version || '—'}</dd></div>
            <div><dt>大小</dt><dd className="num">{bytes(row.size)}</dd></div>
            <div><dt>添加于</dt><dd>{dateTime(row.added_at)}</dd></div>
            <div><dt>更新于</dt><dd>{dateTime(row.updated_at)}</dd></div>
          </dl>
        </div>
      </aside>
    </>
  );
}

// ---------- 对话框 ----------

function IconBox({ src }: { src: string | null }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  return (
    <div className="art size-24 shrink-0 rounded-lg" style={{ '--hue': 215 } as CSSProperties}>
      {src && !failed && <img src={src} alt="图标预览" onError={() => setFailed(true)} />}
    </div>
  );
}

// 图标文件换成 base64，超过上限的当场拒绝
async function readIcon(file: File): Promise<string> {
  if (file.size > MAX_ICON) throw new Error('图标超过 4 MB');
  return readFileBase64(file);
}

function ChangeIconButton({ onPicked, onError }: { onPicked: (b64: string) => void; onError: (msg: string) => void }) {
  return (
    <label className="btn btn-sm cursor-pointer">
      <ImagePlus size={13} />换图标
      <input
        type="file"
        accept="image/*"
        className="hidden"
        onChange={async e => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (!f) return;
          try { onPicked(await readIcon(f)); } catch (err) { onError((err as Error).message); }
        }}
      />
    </label>
  );
}

// current 有值是「更新」：编号必须和它一样
function AddDialog({ current, onClose, onDone }: { current: Homebrew | null; onClose: () => void; onDone: (msg: string) => void }) {
  const qc = useQueryClient();
  const [path, setPath] = useState('');
  const [info, setInfo] = useState<HomebrewInspect | null>(null);
  // 目录里没找到 param.json 时，用户拖进来的 param.json 和 icon0.png
  const [manual, setManual] = useState<ParamInfo | null>(null);
  const [manualError, setManualError] = useState<string | null>(null);
  const [iconB64, setIconB64] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState(current?.description || '');

  const read = useMutation({
    mutationFn: () => api.post<HomebrewInspect>('/homebrew/inspect', { path: path.trim(), except: current?.serial }),
    onSuccess: r => {
      setInfo(r);
      setManual(null);
      setManualError(null);
      setIconB64(null);
      setFileError(null);
      setName(r.name || current?.name || '');
    },
  });

  const serial = manual?.serial || info?.serial || '';
  const version = manual ? manual.version : info?.version || '';
  const mismatch = current && serial && serial !== current.serial
    ? `新目录的编号是 ${serial}，和原来的 ${current.serial} 不一样。编号变了就是另一个程序，请先添加新的，再删掉这个`
    : null;
  const serialError = manual ? manualError : info?.serial_error || null;
  const icon = iconB64 ?? info?.icon_b64 ?? null;
  const canSave = !!info && !!serial && !!name.trim() && !serialError && !mismatch;

  const save = useMutation({
    mutationFn: () => {
      const body = { path: info!.path, serial, name: name.trim(), version, description, ...(iconB64 ? { icon_b64: iconB64 } : {}) };
      return current
        ? api.post<{ homebrew: Homebrew & { warning?: string | null } }>(`/homebrew/${current.serial}/update`, body)
        : api.post<{ homebrew: Homebrew & { warning?: string | null } }>('/homebrew', body);
    },
    onSuccess: r => {
      qc.invalidateQueries({ queryKey: ['homebrew'] });
      const h = r.homebrew;
      onDone(current
        ? `已更新「${h.name}」，旧内容进了网盘回收站，盘游随后会在资源库里看到新版本${h.warning ? `。注意：${h.warning}` : ''}`
        : `已添加「${h.name}」，目录挪到了 ${h.pan_dir}，盘游随后会在资源库里看到它`);
    },
  });

  // param.json、icon0.png 的解析规则和服务端一致
  const takeFiles = async (files: File[]) => {
    setFileError(null);
    for (const f of files) {
      try {
        if (f.name.toLowerCase() === 'param.json') {
          const p = parseParam(await readFileText(f));
          setManual(p);
          if (p.name) setName(p.name);
          if (!p.serial) {
            setManualError('param.json 里没有 titleId');
          } else {
            const qs = new URLSearchParams({ serial: p.serial, path: info?.path || '', ...(current ? { except: current.serial } : {}) });
            setManualError((await api.get<{ error: string | null }>(`/homebrew/check-serial?${qs}`)).error);
          }
        } else if (f.type.startsWith('image/')) {
          setIconB64(await readIcon(f));
        } else {
          setFileError(`不认识 ${f.name}，只需要 param.json 和 icon0.png`);
        }
      } catch (e) {
        setFileError(`${f.name}：${(e as Error).message}`);
      }
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={current ? `更新「${current.name}」` : '添加自制程序'}
      width="max-w-2xl"
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn btn-primary" disabled={!canSave || save.isPending} onClick={() => save.mutate()}>
            {save.isPending ? '正在处理网盘里的目录…' : current ? '确认更新' : '确认添加'}
          </button>
        </>
      }
    >
      <div className="space-y-4 text-[13px]">
        <p className="text-muted">
          {current
            ? `选工具新生成的目录，编号必须还是 ${current.serial}。它会替换网盘里的旧内容，旧内容进网盘回收站。`
            : '选传到网盘里的程序目录（里面有 param.json 和 icon0.png，或者 sce_sys 文件夹，或者只有压缩包）。添加后目录会被挪到转存目录的 <编号>/@folder 里，盘游随后在资源库里看到它。'}
        </p>

        <div className="space-y-2">
          <DirPicker value={path} onChange={setPath} onSubmit={() => path.trim() && read.mutate()} disabled={read.isPending} />
          <div className="flex justify-end">
            <button className="btn btn-sm" disabled={!path.trim().startsWith('/') || read.isPending} onClick={() => read.mutate()}>
              {read.isPending ? '正在读取（要统计大小，大目录要几秒）…' : '读取'}
            </button>
          </div>
        </div>
        <ErrorNote error={read.error} />

        {info && (
          <div className="space-y-3 rounded-lg border border-line bg-[#131a27] p-4">
            <div className="flex gap-4">
              <div className="space-y-2">
                <IconBox src={icon ? iconSrc(icon) : null} />
                <ChangeIconButton onPicked={setIconB64} onError={setFileError} />
              </div>
              <div className="min-w-0 flex-1 space-y-2">
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                  <dt className="text-muted">编号</dt>
                  <dd className="num font-mono">{serial || <span className="text-muted">没读到</span>}</dd>
                  <dt className="text-muted">版本</dt>
                  <dd className="num">{version || <span className="text-muted">没读到</span>}</dd>
                  <dt className="text-muted">大小</dt>
                  <dd className="num">{bytes(info.size)}</dd>
                  {info.archives.length > 0 && (
                    <>
                      <dt className="text-muted">压缩包</dt>
                      <dd className="min-w-0 break-all">{info.archives.join('、')}</dd>
                    </>
                  )}
                </dl>
                <Field label="名字">
                  <input className="field" value={name} maxLength={200} onChange={e => setName(e.target.value)} />
                </Field>
              </div>
            </div>
            <Field label="简介（可不填）">
              <textarea className="field" rows={3} maxLength={1500} value={description} onChange={e => setDescription(e.target.value)} />
            </Field>

            {info.warnings.map(w => <div key={w} className="text-xs text-warn">{w}</div>)}
            {!info.found && (
              <label
                className={cx(
                  'flex cursor-pointer flex-col items-center gap-1.5 rounded-lg border border-dashed px-4 py-5 text-center text-muted transition-colors',
                  dragging ? 'border-[#4d8bff] bg-[#4d8bff]/10' : 'border-line',
                )}
                onDragOver={e => { e.preventDefault(); setDragging(true); }}
                onDragLeave={() => setDragging(false)}
                onDrop={e => { e.preventDefault(); setDragging(false); takeFiles(Array.from(e.dataTransfer.files)); }}
              >
                <Upload size={18} />
                <span>
                  {manual
                    ? `已读到 param.json（${manual.serial || '没有编号'}）${icon ? '和图标' : ''}，还可以继续拖`
                    : '这个目录里没找到 param.json（只有压缩包时常见）。把工具输出里的 param.json 和 icon0.png 拖到这里，或点击选择'}
                </span>
                <input
                  type="file"
                  multiple
                  accept=".json,image/*"
                  className="hidden"
                  onChange={e => { takeFiles(Array.from(e.target.files || [])); e.target.value = ''; }}
                />
              </label>
            )}
            {fileError && <div className="text-xs text-bad">{fileError}</div>}
            {(serialError || mismatch) && <div className="rounded-lg bg-bad-soft px-3 py-2 text-bad">{serialError || mismatch}</div>}
            {current && name.trim() !== current.name && (
              <div className="text-xs text-muted">原来的名字是「{current.name}」，更新会改成上面的名字。</div>
            )}
          </div>
        )}
        <ErrorNote error={save.error} />
      </div>
    </Modal>
  );
}

function EditDialog({ row, onClose, onDone }: { row: Homebrew; onClose: () => void; onDone: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(row.name);
  const [description, setDescription] = useState(row.description);
  const [iconB64, setIconB64] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () => api.put(`/homebrew/${row.serial}`, { name: name.trim(), description, ...(iconB64 ? { icon_b64: iconB64 } : {}) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['homebrew'] }); onDone(); },
  });
  return (
    <Modal
      open
      onClose={onClose}
      title={`编辑「${row.name}」`}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn btn-primary" disabled={!name.trim() || save.isPending} onClick={() => save.mutate()}>保存</button>
        </>
      }
    >
      <div className="space-y-3 text-[13px]">
        <div className="flex items-end gap-3">
          <IconBox src={iconB64 ? iconSrc(iconB64) : row.icon_url || null} />
          <ChangeIconButton onPicked={setIconB64} onError={setFileError} />
        </div>
        {fileError && <div className="text-xs text-bad">{fileError}</div>}
        <Field label="名字"><input className="field" value={name} maxLength={200} onChange={e => setName(e.target.value)} /></Field>
        <Field label="简介"><textarea className="field" rows={4} maxLength={1500} value={description} onChange={e => setDescription(e.target.value)} /></Field>
        <ErrorNote error={save.error} />
      </div>
    </Modal>
  );
}

function DeleteDialog({ row, onClose, onDone }: { row: Homebrew; onClose: () => void; onDone: (msg: string) => void }) {
  const qc = useQueryClient();
  const del = useMutation({
    mutationFn: () => api.del<{ ok: boolean; trashed: boolean }>(`/homebrew/${row.serial}`),
    onSuccess: r => {
      qc.invalidateQueries({ queryKey: ['homebrew'] });
      onDone(r.trashed
        ? `已删除「${row.name}」；百度要求安全验证、不能直接删除，网盘里的文件移到了 /盘游/待删除，需要你在百度网盘 App 里清空它才会释放空间`
        : `已删除「${row.name}」，网盘里的文件进了回收站`);
    },
  });
  return (
    <Modal
      open
      onClose={onClose}
      title="删除自制程序"
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn btn-danger" disabled={del.isPending} onClick={() => del.mutate()}>
            <Trash2 size={14} />{del.isPending ? '正在删除网盘里的目录…' : '确认删除'}
          </button>
        </>
      }
    >
      <div className="space-y-3 text-[13px]">
        <p>
          将从网盘删除 <span className="break-all font-mono">{row.pan_dir.replace(/\/@folder$/, '')}</span>（{bytes(row.size)}），并从资源库里去掉「{row.name}」，盘游里不再显示。
        </p>
        <p className="text-bad">网盘里只有这一份，删了转不回来。</p>
        <p className="text-muted">文件会进百度网盘回收站；百度要求安全验证、不能直接删除时，改为移到 /盘游/待删除，需要你在百度网盘 App 里清空它才会释放空间。</p>
        <ErrorNote error={del.error} />
      </div>
    </Modal>
  );
}
