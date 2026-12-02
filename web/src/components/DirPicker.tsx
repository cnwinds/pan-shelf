import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight, File, Folder } from 'lucide-react';
import { api, type StorageEntry } from '../lib/api';
import { bytes } from '../lib/format';
import { ErrorNote } from './ui';

const MAX_ROWS = 300;

// 网盘目录：可以直接输入路径，也可以点「浏览」逐级点进去选
export function DirPicker({ value, onChange, onSubmit, disabled }: {
  value: string;
  onChange: (path: string) => void;
  onSubmit?: () => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [browse, setBrowse] = useState('/');
  const ls = useQuery({
    queryKey: ['storage-ls', browse],
    queryFn: () => api.get<{ path: string; rows: StorageEntry[] }>(`/storage/ls?path=${encodeURIComponent(browse)}`),
    enabled: open,
    staleTime: 0,
  });
  const rows = [...(ls.data?.rows || [])].sort((a, b) => Number(b.isdir) - Number(a.isdir) || a.name.localeCompare(b.name));
  const crumbs = browse.split('/').filter(Boolean);

  return (
    <div className="space-y-2">
      <div className="flex gap-2">
        <input
          className="field font-mono"
          value={value}
          disabled={disabled}
          placeholder="/游戏资源/PS5/homebrew/PPSA93339"
          onChange={e => onChange(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') onSubmit?.(); }}
        />
        <button
          type="button"
          className="btn shrink-0"
          disabled={disabled}
          onClick={() => {
            if (!open) setBrowse(value.startsWith('/') ? value.replace(/\/+$/, '') || '/' : '/');
            setOpen(v => !v);
          }}
        >
          <Folder size={14} />浏览
        </button>
      </div>
      {open && (
        <div className="rounded-lg border border-line bg-[#131a27]">
          <div className="flex flex-wrap items-center gap-1 border-b border-line px-3 py-2 text-[13px]">
            <button type="button" className="hover:underline" onClick={() => setBrowse('/')}>网盘根目录</button>
            {crumbs.map((c, i) => (
              <span key={i} className="flex items-center gap-1">
                <ChevronRight size={13} className="text-muted" />
                <button type="button" className="hover:underline" onClick={() => setBrowse('/' + crumbs.slice(0, i + 1).join('/'))}>{c}</button>
              </span>
            ))}
            <button
              type="button"
              className="btn btn-sm btn-primary ml-auto"
              onClick={() => { onChange(browse); setOpen(false); }}
              disabled={browse === '/'}
              title={browse === '/' ? '不能选网盘根目录' : undefined}
            >
              选择这个目录
            </button>
          </div>
          <div className="max-h-56 overflow-y-auto py-1 text-[13px]">
            <ErrorNote error={ls.error} />
            {ls.isFetching && !ls.data && <div className="px-3 py-2 text-muted">正在读取目录…</div>}
            {ls.data && rows.length === 0 && <div className="px-3 py-2 text-muted">这个目录是空的</div>}
            {rows.slice(0, MAX_ROWS).map(r => r.isdir ? (
              <button key={r.path} type="button" className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-paper/50" onClick={() => setBrowse(r.path)}>
                <Folder size={14} className="shrink-0 text-[#4d8bff]" />
                <span className="min-w-0 truncate">{r.name}</span>
              </button>
            ) : (
              <div key={r.path} className="flex items-center gap-2 px-3 py-1.5 text-muted">
                <File size={14} className="shrink-0" />
                <span className="min-w-0 flex-1 truncate">{r.name}</span>
                <span className="num shrink-0 text-xs">{bytes(r.size)}</span>
              </div>
            ))}
            {rows.length > MAX_ROWS && <div className="px-3 py-1.5 text-xs text-muted">只列出前 {MAX_ROWS} 项</div>}
          </div>
        </div>
      )}
    </div>
  );
}
