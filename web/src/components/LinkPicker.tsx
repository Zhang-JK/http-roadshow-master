import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import type { Project, ProjectType } from '../types';
import { TYPE_LABELS } from '../lib/format';
import { Modal } from './Modal';
import { SlideFrame } from './SlideFrame';
import { useToast } from './Toast';

export const MAX_LINKS = 8;
const MAX_SHOWN = 30;

/** What a chip needs of a linked (or about to be linked) roadshow. */
export interface LinkItem {
  id: string;
  name: string;
  type: ProjectType;
  pageCount: number;
  /** R1, R2…: set once linked. */
  ref?: string;
}

/**
 * Picks other roadshows (decks or templates with pages) whose content the AI may read, read-only.
 * `linked`: ids already linked or picked, shown as such.
 */
export function LinkPicker({ excludeId, linked, onClose, onPick }: { excludeId?: string; linked: string[]; onClose: () => void; onPick: (picked: Project[]) => void }) {
  const toast = useToast();
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [query, setQuery] = useState('');
  const [type, setType] = useState<'all' | ProjectType>('all');
  const [picked, setPicked] = useState<string[]>([]);
  const room = MAX_LINKS - linked.length;

  useEffect(() => {
    api
      .get<{ projects: Project[] }>('/api/projects')
      .then((r) => setProjects(r.projects.filter((p) => p.id !== excludeId && p.status !== 'generating' && p.pageCount > 0)))
      .catch((e) => toast(e.message, 'error'));
  }, [excludeId, toast]);

  // Esc closes only the picker, not a dialog it was opened from.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (projects ?? []).filter((p) => (type === 'all' || p.type === type) && (!q || p.name.toLowerCase().includes(q)));
  }, [projects, query, type]);

  const toggle = (id: string) =>
    setPicked((list) => {
      if (list.includes(id)) return list.filter((x) => x !== id);
      if (list.length >= room) {
        toast(`最多关联 ${MAX_LINKS} 个路演`, 'error');
        return list;
      }
      return [...list, id];
    });

  return (
    <Modal
      title="关联其他路演（只读参考）"
      onClose={onClose}
      wide
      footer={
        <>
          <span className="muted small">AI 可以只读查阅所选路演的全部内容，不会修改它们{room < MAX_LINKS ? ` · 还可以关联 ${room} 个` : ''}</span>
          <div className="spacer" />
          <button className="btn" onClick={onClose}>取消</button>
          <button
            className="btn btn-primary"
            disabled={!picked.length}
            data-testid="link-confirm"
            onClick={() => onPick(picked.map((id) => projects!.find((p) => p.id === id)!))}
          >
            关联{picked.length ? ` ${picked.length} 个` : ''}
          </button>
        </>
      }
    >
      <div className="row gap link-filter">
        <input className="search" placeholder="搜索名称" value={query} onChange={(e) => setQuery(e.target.value)} data-testid="link-search" autoFocus />
        <div className="seg">
          {(['all', 'deck', 'template'] as const).map((t) => (
            <button key={t} type="button" className={type === t ? 'on' : ''} onClick={() => setType(t)}>
              {t === 'all' ? '全部' : TYPE_LABELS[t]}
            </button>
          ))}
        </div>
      </div>
      {projects === null ? (
        <div className="center"><div className="spinner" /></div>
      ) : !shown.length ? (
        <div className="empty small"><p>{projects.length ? '没有符合条件的路演' : '还没有其他已生成的路演材料或模板'}</p></div>
      ) : (
        <>
          <div className="template-pick-grid">
            {shown.slice(0, MAX_SHOWN).map((p) => {
              const done = linked.includes(p.id);
              const on = picked.includes(p.id);
              return (
                <button
                  key={p.id}
                  type="button"
                  className={`template-pick ${on ? 'on' : ''} ${done ? 'off' : ''}`}
                  disabled={done}
                  onClick={() => toggle(p.id)}
                  data-testid="link-option"
                >
                  <div className="thumb" style={{ aspectRatio: `${p.width} / ${p.height}` }}>
                    <SlideFrame src={`/api/projects/${p.id}/html?pageId=${p.firstPageId}&v=${p.versionNo}`} width={p.width} height={p.height} />
                  </div>
                  <div className="tp-name">
                    {on && <span className="pick-mark">✓</span>}
                    {p.name}
                  </div>
                  <div className="tp-meta">
                    {TYPE_LABELS[p.type]} · {p.pageCount} 页{p.archivedAt ? ' · 已归档' : ''}{done ? ' · 已关联' : ''}
                  </div>
                </button>
              );
            })}
          </div>
          {shown.length > MAX_SHOWN && <p className="muted small">还有 {shown.length - MAX_SHOWN} 个，请输入名称搜索</p>}
        </>
      )}
    </Modal>
  );
}

/** Linked roadshows as chips: R1 name (type, pages), with a link to open it and an optional remove button. */
export function LinkChips({ links, onRemove, testId = 'link-chips' }: { links: LinkItem[]; onRemove?: (id: string) => void; testId?: string }) {
  if (!links.length) return null;
  return (
    <div className="link-chips" data-testid={testId}>
      {links.map((l) => (
        <span key={l.id} className="link-chip" title={`${l.ref ? `${l.ref}：` : ''}${l.name}（${TYPE_LABELS[l.type]}，${l.pageCount} 页，只读）`}>
          {l.ref ? <b>{l.ref}</b> : <b className="new">新</b>}
          <Link to={`/p/${l.id}`} target="_blank" rel="noreferrer">{l.name}</Link>
          <small>{TYPE_LABELS[l.type]} · {l.pageCount} 页</small>
          {onRemove && (
            <button type="button" className="icon-btn" onClick={() => onRemove(l.id)} title="取消关联" aria-label={`取消关联 ${l.name}`}>
              ✕
            </button>
          )}
        </span>
      ))}
    </div>
  );
}
