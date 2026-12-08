import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, download } from '../api';
import { useAuth } from '../auth';
import type { Asset, DeckDoc, Job, LinkedRoadshow, Project, SelectedElement, Version } from '../types';
import { reviewText } from '../types';
import { SlideFrame } from '../components/SlideFrame';
import { useToast } from '../components/Toast';
import { HistoryPanel } from '../components/HistoryPanel';
import { AssetsPanel } from '../components/AssetsPanel';
import { FilesPanel } from '../components/FilesPanel';
import { QuestionCard } from '../components/QuestionCard';
import { ShareDialog } from '../components/ShareDialog';
import { SlideShow } from '../components/SlideShow';
import { addFiles, RefFileList, SLIDES_ACCEPT, uploadRefFiles, type RefFile } from '../components/RefFiles';
import { LinkChips, LinkPicker } from '../components/LinkPicker';
import { duration, elapsed, num, speed, TYPE_LABELS } from '../lib/format';

function progressText(j: Job): string {
  const live = j.stats?.live;
  if (live?.queued) return `排队等待模型空闲（接入点都在处理其他请求）· 已等待 ${duration(live.waitingMs)} · 已用 ${elapsed(j.createdAt)}`;
  if (!j.progress) return `排队中 · 已等待 ${elapsed(j.createdAt)}`;
  const parts = [j.progress.stage];
  if (live && !live.tokens && live.waitingMs > 5000) parts.push(`等待模型响应 ${duration(live.waitingMs)}`);
  if (live?.tokensPerSec) parts.push(`${live.parallel > 1 ? `${live.parallel} 路并行，合计 ` : ''}${speed(live.tokensPerSec)}`);
  else if (live && live.parallel > 1) parts.push(`${live.parallel} 路并行`);
  if (j.stats && (j.stats.promptTokens || j.stats.completionTokens)) {
    parts.push(`输入 ${num(j.stats.promptTokens)} / 输出 ${num(j.stats.completionTokens)} tokens`);
  } else if (j.progress.chars) parts.push(`${j.progress.chars.toLocaleString()} 字符`);
  parts.push(`已用 ${elapsed(j.createdAt)}`);
  return parts.join(' · ');
}

interface ProjectResponse {
  project: Project;
  template: { id: string; name: string } | null;
  assets: Asset[];
  links: LinkedRoadshow[];
  /** The upload number (文件 N) the next uploaded file gets. */
  nextUploadNo: number;
}

type ScopeMode = 'global' | 'page';

export function EditorPage() {
  const { id } = useParams<{ id: string }>();
  const nav = useNavigate();
  const toast = useToast();
  const { user } = useAuth();
  const [data, setData] = useState<ProjectResponse | null>(null);
  const [versions, setVersions] = useState<Version[]>([]);
  const [failedJobs, setFailedJobs] = useState<Job[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [pageId, setPageId] = useState<string>('');
  const [selection, setSelection] = useState<SelectedElement[]>([]);
  const [scopeMode, setScopeMode] = useState<ScopeMode>('global');
  const [prompt, setPrompt] = useState('');
  const [attachments, setAttachments] = useState<RefFile[]>([]);
  /** Roadshows to link with the next request. */
  const [newLinks, setNewLinks] = useState<Project[]>([]);
  const [pickingLinks, setPickingLinks] = useState(false);
  const [sending, setSending] = useState(false);
  const [tab, setTab] = useState<'history' | 'files' | 'assets'>('history');
  const [preview, setPreview] = useState<{ version: Version; doc: DeckDoc } | null>(null);
  const [showFrom, setShowFrom] = useState<number | null>(null);
  const [exporting, setExporting] = useState<string | null>(null);
  const [exportMenu, setExportMenu] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [textEditing, setTextEditing] = useState(false);
  const [frameNonce, setFrameNonce] = useState(0);
  /** The page being dragged in the rail, and the page it is over: it would land before or after that one. */
  const [drag, setDrag] = useState<{ id: string; over?: string; after?: boolean } | null>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  /** eid of the element being typed into in the stage; while set, polling must not reload the frame. */
  const textEditRef = useRef<string | null>(null);
  const versionRef = useRef(-1);
  const myJobs = useRef(new Set<string>());
  const seenJobs = useRef(new Set<string>());

  const project = data?.project;
  const liveDoc = project?.doc;
  const doc = preview?.doc ?? liveDoc;
  const pages = doc?.pages ?? [];
  const pageIndex = Math.max(0, pages.findIndex((p) => p.id === pageId));
  const currentPage = pages[pageIndex];

  const loadHistory = useCallback(() => {
    if (!id) return;
    api
      .get<{ versions: Version[]; failedJobs: Job[] }>(`/api/projects/${id}/versions`)
      .then((v) => {
        setVersions(v.versions);
        setFailedJobs(v.failedJobs ?? []);
      })
      .catch(() => {});
  }, [id]);

  const loadProject = useCallback(async () => {
    if (!id || textEditRef.current) return;
    try {
      const r = await api.get<ProjectResponse>(`/api/projects/${id}`);
      if (r.project.versionNo !== versionRef.current) {
        versionRef.current = r.project.versionNo;
        setData(r);
        loadHistory();
      } else {
        setData((d) => (d ? { ...d, assets: r.assets, links: r.links, nextUploadNo: r.nextUploadNo, project: { ...d.project, status: r.project.status, error: r.project.error, name: r.project.name, share: r.project.share } } : r));
      }
    } catch (e) {
      toast((e as Error).message, 'error');
      if ((e as { status?: number }).status === 404) nav('/templates');
    }
  }, [id, nav, toast, loadHistory]);

  const loadJobs = useCallback(async () => {
    if (!id) return;
    const r = await api.get<{ jobs: Job[] }>(`/api/projects/${id}/jobs?active=1`).catch(() => null);
    if (!r) return;
    setJobs(r.jobs);
    const active = new Set(r.jobs.map((j) => j.id));
    // A request finished (mine or someone else's): a failure only shows up in the history, so refresh it.
    if ([...seenJobs.current, ...myJobs.current].some((jid) => !active.has(jid))) loadHistory();
    seenJobs.current = active;
    for (const jid of [...myJobs.current]) {
      if (active.has(jid)) continue;
      myJobs.current.delete(jid);
      const { job } = await api.get<{ job: Job }>(`/api/jobs/${jid}`);
      if (job.status === 'done')
        toast(`${job.kind === 'create' ? '生成完成' : '修改已应用'}${job.review ? `（${reviewText(job.review)}）` : ''}`, 'success');
      else if (job.status === 'error')
        toast(`${job.kind === 'create' ? '生成' : '修改'}失败（已记入修改历史，${job.resume ? `已保存进度，可从中断处继续` : '可重试'}）：${job.error}`, 'error');
      loadProject();
    }
  }, [id, toast, loadProject, loadHistory]);

  const retry = async (j: Job) => {
    try {
      const r = await api.post<{ job: Job }>(`/api/jobs/${j.id}/retry`);
      myJobs.current.add(r.job.id);
      setJobs((list) => [...list, { ...r.job, userName: user?.displayName }]);
      toast('已重新提交该请求', 'info');
      loadHistory();
      loadProject();
    } catch (e) {
      toast((e as Error).message, 'error');
      loadHistory();
    }
  };

  const resume = async (j: Job) => {
    try {
      const r = await api.post<{ job: Job }>(`/api/jobs/${j.id}/resume`);
      myJobs.current.add(r.job.id);
      setJobs((list) => [...list.filter((x) => x.id !== r.job.id), { ...r.job, userName: j.userName }]);
      toast(`正在从中断处继续：${j.resume?.label ?? ''}`, 'info');
      loadHistory();
      loadProject();
    } catch (e) {
      toast((e as Error).message, 'error');
      loadHistory();
    }
  };

  useEffect(() => {
    versionRef.current = -1;
    setData(null);
    setPreview(null);
    setSelection([]);
    loadProject();
    loadJobs();
  }, [id, loadProject, loadJobs]);

  useEffect(() => {
    const t1 = setInterval(loadProject, 4000);
    const t2 = setInterval(loadJobs, jobs.length ? 1500 : 4000);
    return () => {
      clearInterval(t1);
      clearInterval(t2);
    };
  }, [loadProject, loadJobs, jobs.length]);

  // Track jobs started by me (including the initial generation) so I get notified when they finish.
  useEffect(() => {
    for (const j of jobs) if (j.userId === user?.id) myJobs.current.add(j.id);
  }, [jobs, user]);

  useEffect(() => {
    if (!pages.length) return;
    if (!pages.some((p) => p.id === pageId)) setPageId(pages[0].id);
  }, [pages, pageId]);

  const endTextEdit = () => {
    textEditRef.current = null;
    setTextEditing(false);
  };

  useEffect(() => {
    setSelection([]);
    endTextEdit();
  }, [pageId, preview]);

  const saveText = useCallback(
    async (m: { eid: string; pageId: string; text: string; oldText: string; run?: number }) => {
      try {
        const r = await api.put<{ versionNo?: number; unchanged?: boolean }>(
          `/api/projects/${id}/pages/${encodeURIComponent(m.pageId)}/elements/${encodeURIComponent(m.eid)}/text`,
          { text: m.text, oldText: m.oldText, ...(typeof m.run === 'number' ? { run: m.run } : {}) },
        );
        if (!r.unchanged) toast(`文字已保存（v${r.versionNo}）`, 'success');
      } catch (e) {
        toast(`文字没有保存：${(e as Error).message}`, 'error');
        endTextEdit();
        setFrameNonce((n) => n + 1);
      }
      loadProject();
    },
    [id, toast, loadProject],
  );

  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      const m = e.data;
      if (m?.source !== 'rs-frame' || e.source !== frameRef.current?.contentWindow) return;
      if (m.type === 'selection') setSelection(m.items as SelectedElement[]);
      else if (m.type === 'text-edit-start') {
        textEditRef.current = m.eid;
        setTextEditing(true);
      } else if (m.type === 'text-edit-commit' || m.type === 'text-edit-cancel') {
        if (textEditRef.current === m.eid) endTextEdit();
        if (m.type === 'text-edit-commit') saveText(m);
        else if (m.empty) toast('文字不能为空，已恢复原来的文字；如需删除这个元素，请用 AI 修改', 'info');
      } else if (m.type === 'text-edit-denied') {
        toast(`「${m.label}」这里没有可以直接修改的文字（图片、图标或空白处）：请双击文字本身，或在下方描述修改交给 AI`, 'info');
      }
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, [saveText, toast]);

  const goPage = useCallback(
    (delta: number) => {
      if (!pages.length) return;
      const next = Math.max(0, Math.min(pages.length - 1, pageIndex + delta));
      setPageId(pages[next].id);
    },
    [pages, pageIndex],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName;
      if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT') return;
      if (e.key === 'ArrowRight' || e.key === 'PageDown') goPage(1);
      if (e.key === 'ArrowLeft' || e.key === 'PageUp') goPage(-1);
      if (e.key === 'Escape') setSelection([]);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [goPage]);

  const endShow = useCallback(
    (i: number) => {
      setShowFrom(null);
      const p = doc?.pages[i];
      if (p) setPageId(p.id);
    },
    [doc],
  );

  const postToFrame = (msg: unknown) => frameRef.current?.contentWindow?.postMessage(msg, '*');
  const clearSelection = () => postToFrame({ type: 'rs-set-selection', eids: [] });

  const pageOnlySelected = selection.length === 1 && selection[0].isPage;
  const effectiveScope: 'global' | 'page' | 'element' =
    selection.length && !pageOnlySelected ? 'element' : pageOnlySelected ? 'page' : scopeMode;

  const scopeText =
    effectiveScope === 'element'
      ? `第 ${pageIndex + 1} 页 · 选中 ${selection.length} 个元素`
      : effectiveScope === 'page'
        ? `第 ${pageIndex + 1} 页（整页）`
        : `整份材料（共 ${pages.length} 页）`;

  const send = async () => {
    if (!prompt.trim() || !project) return;
    setSending(true);
    try {
      const attachmentIds = attachments.length ? await uploadRefFiles(api.post, project.id, attachments) : [];
      const r = await api.post<{ job: Job }>(`/api/projects/${project.id}/edit`, {
        prompt: prompt.trim(),
        scope: effectiveScope,
        pageId: effectiveScope === 'global' ? undefined : currentPage?.id,
        elementIds: effectiveScope === 'element' ? selection.map((s) => s.eid) : [],
        attachmentIds,
        linkIds: newLinks.map((p) => p.id),
      });
      if (attachmentIds.length || newLinks.length) {
        setAttachments([]);
        setNewLinks([]);
        loadProject();
      }
      myJobs.current.add(r.job.id);
      setJobs((j) => [...j, { ...r.job, userName: user?.displayName }]);
      setPrompt('');
      toast(`已提交：${scopeText}`, 'info');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setSending(false);
    }
  };

  const pageOp = async (op: 'delete' | 'duplicate', pid: string) => {
    if (!project) return;
    if (op === 'delete' && !confirm('确定删除这一页？（可在历史记录中恢复）')) return;
    try {
      await api.post(`/api/projects/${project.id}/pages/${pid}/${op}`);
      await loadProject();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  /** Shown in the new order at once; the saved version replaces it when it arrives. */
  const movePageTo = async (pid: string, toIndex: number) => {
    if (!project) return;
    setData((d) => {
      if (!d?.project.doc) return d;
      const rest = d.project.doc.pages.filter((p) => p.id !== pid);
      rest.splice(toIndex, 0, d.project.doc.pages.find((p) => p.id === pid)!);
      return { ...d, project: { ...d.project, doc: { ...d.project.doc, pages: rest } } };
    });
    try {
      await api.post(`/api/projects/${project.id}/pages/${pid}/move`, { toIndex });
    } catch (e) {
      toast((e as Error).message, 'error');
      versionRef.current = -1;
    }
    await loadProject();
  };
  /** Where the dragged page would land (its index among the others), or null when it would stay put. */
  const dropIndex = (d: typeof drag) => {
    if (!d || d.over === undefined) return null;
    const at = pages.filter((p) => p.id !== d.id).findIndex((p) => p.id === d.over);
    if (at < 0) return null;
    const to = at + (d.after ? 1 : 0);
    return to === pages.findIndex((p) => p.id === d.id) ? null : to;
  };
  const pendingDrop = dropIndex(drag);

  const doExport = async (format: 'html' | 'pdf' | 'pdf-image' | 'pptx' | 'zip') => {
    if (!project) return;
    setExportMenu(false);
    setExporting(format === 'pdf-image' ? 'pdf' : format);
    try {
      const v = preview ? `&version=${preview.version.id}` : '';
      const ext = format === 'pdf-image' ? 'pdf' : format;
      await download(`/api/projects/${project.id}/export?format=${format}${v}`, `${project.name}.${ext}`);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setExporting(null);
    }
  };

  const openPreview = async (v: Version) => {
    const r = await api.get<{ doc: DeckDoc }>(`/api/projects/${id}/versions/${v.id}`);
    setPreview({ version: v, doc: r.doc });
  };

  const revert = async (v: Version) => {
    if (!confirm(`确定将项目恢复到 v${v.versionNo}？当前内容会保留在历史记录中。`)) return;
    try {
      await api.post(`/api/projects/${id}/versions/${v.id}/revert`);
      setPreview(null);
      toast(`已恢复到 v${v.versionNo}`, 'success');
      loadProject();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const locateElement = (pageNo: number | undefined, eid: string) => {
    if (preview) setPreview(null);
    const target = pageNo ? pages[pageNo - 1] : undefined;
    if (target && target.id !== pageId) setPageId(target.id);
    setTimeout(() => postToFrame({ type: 'rs-flash', eid }), target && target.id !== pageId ? 600 : 50);
  };

  const saveName = async () => {
    setEditingName(false);
    if (!project || !nameDraft.trim() || nameDraft.trim() === project.name) return;
    try {
      await api.patch(`/api/projects/${project.id}`, { name: nameDraft.trim() });
      loadProject();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const createJob = jobs.find((j) => j.kind === 'create');
  const resumableCreate = failedJobs.find((j) => j.kind === 'create' && j.resume);
  const editJobs = jobs.filter((j) => j.kind === 'edit');
  const initialSelection = useMemo(() => selection.map((s) => s.eid), [doc, frameNonce]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!project) return <div className="center-screen"><div className="spinner" /></div>;
  const backTo = project.type === 'template' ? '/templates' : project.folderId ? `/decks?folder=${encodeURIComponent(project.folderId)}` : '/decks';
  const hasContent = !!liveDoc?.pages.length;

  return (
    <div className="editor">
      <header className="editor-top">
        <Link to={backTo} className="btn btn-ghost">← 返回</Link>
        <span className={`badge badge-${project.type}`}>{TYPE_LABELS[project.type]}</span>
        {editingName ? (
          <input
            className="name-input"
            autoFocus
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            onBlur={saveName}
            onKeyDown={(e) => e.key === 'Enter' && saveName()}
          />
        ) : (
          <h1 className="editor-title" title="点击重命名" onClick={() => { setNameDraft(project.name); setEditingName(true); }}>
            {project.name}
          </h1>
        )}
        <span className="muted small">v{project.versionNo} · {liveDoc?.width}×{liveDoc?.height}</span>
        {project.archivedAt && (
          <span
            className="badge badge-archived"
            title={project.type === 'template' ? '已归档：不会出现在新建路演材料的模板列表中' : '已归档：在列表的「已归档」中'}
            data-testid="archived-badge"
          >
            已归档
          </span>
        )}
        {data?.template && (
          <Link className="muted small link" to={`/p/${data.template.id}`}>模板：{data.template.name}</Link>
        )}
        <div className="spacer" />
        {jobs.some((j) => j.question) && <span className="pill pill-ask" data-testid="question-pill">AI 在等你回答</span>}
        {jobs.length > 0 && <span className="pill pill-busy"><span className="dot" /> {jobs.length} 个任务进行中</span>}
        <button
          className="btn"
          disabled={!doc?.pages.length}
          onClick={() => setShowFrom(Math.max(0, pageIndex))}
          title={`从当前页开始全屏放映${preview ? `（v${preview.version.versionNo}）` : ''}：单击或 → 下一页，← 上一页，Esc 退出`}
          data-testid="present-btn"
        >
          ▶ 放映
        </button>
        <button className={`btn ${project.share ? 'btn-shared' : ''}`} onClick={() => setSharing(true)} title="生成链接，无需登录即可查看" data-testid="share-btn">
          {project.share ? '已分享' : '分享'}
        </button>
        <div className="export">
          <button className="btn btn-primary" disabled={!hasContent || !!exporting} onClick={() => setExportMenu((m) => !m)} data-testid="export-btn">
            {exporting ? `正在导出 ${exporting.toUpperCase()}…` : `导出${preview ? `（v${preview.version.versionNo}）` : ''} ▾`}
          </button>
          {exportMenu && (
            <div className="dropdown right" onMouseLeave={() => setExportMenu(false)}>
              <button onClick={() => doExport('html')}>下载 HTML（可直接演示）</button>
              <button onClick={() => doExport('pdf')}>导出 PDF（矢量，可选中文字）</button>
              <button onClick={() => doExport('pdf-image')}>导出 PDF（图片，与预览完全一致）</button>
              <button onClick={() => doExport('pptx')}>导出 PPT（.pptx）</button>
              <button onClick={() => doExport('zip')} data-testid="export-zip">下载源文件（.zip：README、样式、分页 HTML）</button>
            </div>
          )}
        </div>
      </header>
      {showFrom !== null && doc && <SlideShow doc={doc} startIndex={showFrom} onClose={endShow} />}
      {sharing && (
        <ShareDialog
          project={project}
          onChanged={(share) => setData((d) => (d ? { ...d, project: { ...d.project, share } } : d))}
          onClose={() => setSharing(false)}
        />
      )}

      {!hasContent ? (
        <div className="gen-state">
          {project.status === 'error' ? (
            <>
              <div className="gen-icon">⚠️</div>
              <h2>生成失败</h2>
              <pre className="error-box">{project.error}</pre>
              {resumableCreate && (
                <>
                  <button className="btn btn-primary" onClick={() => resume(resumableCreate)} data-testid="resume-generation-btn">
                    从中断处继续
                  </button>
                  <p className="muted small" data-testid="resume-generation-info">
                    已保存进度：{resumableCreate.resume!.label}，继续时不会重做已完成的部分
                  </p>
                </>
              )}
              <button
                className={`btn ${resumableCreate ? '' : 'btn-primary'}`}
                onClick={async () => {
                  const failed = failedJobs.find((j) => j.kind === 'create' && !j.retriedBy);
                  if (failed) return retry(failed);
                  try {
                    const r = await api.post<{ job: Job }>(`/api/projects/${project.id}/regenerate`);
                    myJobs.current.add(r.job.id);
                    loadProject();
                    loadJobs();
                  } catch (e) {
                    toast((e as Error).message, 'error');
                  }
                }}
                data-testid="regenerate-btn"
              >
                {resumableCreate ? '从头重新生成' : '重新生成'}
              </button>
              {failedJobs.length > 0 && (
                <p className="muted small">
                  已失败 {failedJobs.length} 次{failedJobs[0].userName ? `，最近一次由 ${failedJobs[0].userName} 发起` : ''}
                  {failedJobs[0].durationMs ? `，耗时 ${duration(failedJobs[0].durationMs)}` : ''}
                </p>
              )}
            </>
          ) : (
            <>
              {createJob?.question ? <QuestionCard job={createJob} onAnswered={loadJobs} /> : <div className="spinner big" />}
              <h2>AI 正在生成{TYPE_LABELS[project.type]}…</h2>
              <p className="muted">
                <span data-testid="job-progress">{createJob ? progressText(createJob) : '正在准备请求…'}</span>
              </p>
              <p className="muted small">
                耗时取决于模型输出速度：在线模型通常 1–3 分钟；本地部署的模型（约 20–30 tokens/秒）生成并自检一份完整{TYPE_LABELS[project.type]}可能需要 20–60 分钟。输出 tokens 在增长就说明仍在生成。你可以离开此页面，稍后回来查看。
              </p>
            </>
          )}
        </div>
      ) : (
        <div className="editor-body">
          <aside className="pages-rail">
            <div className="rail-head" title={preview ? undefined : '拖动缩略图调整页面顺序（也可聚焦后按 Alt + ↑ ↓）'}>
              页面 <span className="muted">{pages.length}</span>
            </div>
            <div
              className="rail-list"
              onDragLeave={(e) => {
                if (drag && !e.currentTarget.contains(e.relatedTarget as Node)) setDrag({ id: drag.id });
              }}
            >
              {pages.map((p, i) => (
                <div
                  key={p.id}
                  className={[
                    'rail-item',
                    p.id === currentPage?.id ? 'on' : '',
                    drag?.id === p.id ? 'dragging' : '',
                    pendingDrop !== null && drag?.over === p.id ? (drag.after ? 'drop-after' : 'drop-before') : '',
                  ].join(' ').trim()}
                  onClick={() => setPageId(p.id)}
                  tabIndex={0}
                  aria-label={`第 ${i + 1} 页${preview ? '' : '，拖动或按 Alt + 上下方向键调整顺序'}`}
                  draggable={!preview}
                  onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', `第 ${i + 1} 页`);
                    setDrag({ id: p.id });
                  }}
                  onDragEnd={() => setDrag(null)}
                  onDragOver={(e) => {
                    if (!drag) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    const box = e.currentTarget.getBoundingClientRect();
                    const after = e.clientY > box.top + box.height / 2;
                    if (drag.over !== p.id || drag.after !== after) setDrag({ id: drag.id, over: p.id, after });
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDrag(null);
                    if (pendingDrop !== null && drag) movePageTo(drag.id, pendingDrop);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') setPageId(p.id);
                    if (preview || !e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
                    e.preventDefault();
                    const to = i + (e.key === 'ArrowUp' ? -1 : 1);
                    if (to < 0 || to >= pages.length) return;
                    const el = e.currentTarget;
                    movePageTo(p.id, to).then(() => el.isConnected && el.focus());
                  }}
                  data-testid="page-thumb"
                >
                  <span className="rail-no">{i + 1}</span>
                  <div className="rail-thumb" style={{ aspectRatio: `${doc!.width} / ${doc!.height}` }}>
                    <SlideFrame doc={doc} pageId={p.id} width={doc!.width} height={doc!.height} />
                  </div>
                  {!preview && (
                    <div className="rail-ops" onClick={(e) => e.stopPropagation()}>
                      <button title="复制此页" onClick={() => pageOp('duplicate', p.id)}>⧉</button>
                      <button title="删除此页" disabled={pages.length <= 1} onClick={() => pageOp('delete', p.id)} data-testid="page-delete">🗑</button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </aside>

          <section className="stage-col">
            {preview && (
              <div className="preview-banner">
                正在预览历史版本 <strong>v{preview.version.versionNo}</strong>（{preview.version.userName}）
                <div className="spacer" />
                <button className="btn btn-sm" onClick={() => revert(preview.version)}>恢复此版本</button>
                <button className="btn btn-sm btn-ghost" onClick={() => setPreview(null)}>退出预览</button>
              </div>
            )}
            <div className="stage-toolbar">
              <button className="btn btn-sm" onClick={() => goPage(-1)} disabled={pageIndex === 0}>‹ 上一页</button>
              <span className="page-indicator" data-testid="page-indicator">第 {pageIndex + 1} / {pages.length} 页</span>
              <button className="btn btn-sm" onClick={() => goPage(1)} disabled={pageIndex >= pages.length - 1}>下一页 ›</button>
              <div className="spacer" />
              {!preview && <span className="muted small hint">单击选择元素 · 双击直接改文字 · Shift/⌘ 多选 · 拖动框选 · Esc 取消</span>}
            </div>
            <div className="stage">
              {currentPage && (
                <SlideFrame
                  ref={frameRef}
                  key={preview ? `pv-${preview.version.id}` : `live-${frameNonce}`}
                  doc={doc}
                  pageId={currentPage.id}
                  width={doc!.width}
                  height={doc!.height}
                  editor={!preview}
                  initialSelection={initialSelection}
                  fitHeight
                  className="stage-frame"
                  title="页面预览"
                />
              )}
            </div>

            {!preview && (
              <div className="composer">
                {editJobs.filter((j) => j.question).map((j) => (
                  <QuestionCard key={j.id} job={j} onAnswered={loadJobs} />
                ))}
                {editJobs.length > 0 && (
                  <div className="job-list">
                    {editJobs.map((j) => (
                      <div key={j.id} className="job-item">
                        <div className="spinner tiny" />
                        <span className="job-user">{j.userName ?? '某用户'}</span>
                        <span className="job-scope">
                          {j.request.scope === 'global'
                            ? '整份材料'
                            : `第 ${pages.findIndex((p) => p.id === j.request.pageId) + 1} 页${j.request.scope === 'element' ? ` · ${j.request.elementIds?.length} 个元素` : ''}`}
                        </span>
                        <span className="job-prompt" title={j.request.prompt}>{j.request.prompt}</span>
                        <span className="muted small" data-testid="job-progress">{progressText(j)}</span>
                      </div>
                    ))}
                  </div>
                )}
                {textEditing ? (
                  <div className="scope-bar text-edit-bar" data-testid="text-edit-bar">
                    <span className="scope-chip scope-text">✎ 正在第 {pageIndex + 1} 页直接改字</span>
                    <span className="muted small">Enter 保存 · Shift+Enter 换行 · Esc 取消 · 点别处也会保存；不经过 AI，保存后记入修改历史</span>
                    {/* preventDefault on mousedown keeps focus (and the caret) inside the frame. */}
                    <button className="btn btn-xs btn-primary" data-testid="text-edit-save" onMouseDown={(e) => e.preventDefault()} onClick={() => postToFrame({ type: 'rs-text-commit' })}>
                      保存
                    </button>
                    <button className="btn btn-xs btn-ghost" data-testid="text-edit-cancel" onMouseDown={(e) => e.preventDefault()} onClick={() => postToFrame({ type: 'rs-text-cancel' })}>
                      取消
                    </button>
                  </div>
                ) : (
                <div className="scope-bar">
                  <span className="muted small">修改范围：</span>
                  {selection.length && !pageOnlySelected ? (
                    <>
                      <span className="scope-chip scope-element" data-testid="scope-chip">第 {pageIndex + 1} 页 · {selection.length} 个元素</span>
                      {selection.map((s, i) => (
                        <span key={s.eid} className="sel-chip" title={`<${s.tag}> ${s.text}`} onMouseEnter={() => postToFrame({ type: 'rs-flash', eid: s.eid })}>
                          <b>{i + 1}</b> {s.label}
                          {s.text && <em>“{s.text.slice(0, 14)}{s.text.length > 14 ? '…' : ''}”</em>}
                        </span>
                      ))}
                      {selection.length === 1 && (selection[0].textOnly || selection[0].runs === 1) && (
                        <button className="btn btn-xs" data-testid="edit-text-btn" title="不经过 AI，直接在页面上修改这段文字（也可以双击文字）" onClick={() => postToFrame({ type: 'rs-edit-text', eid: selection[0].eid })}>
                          ✎ 直接改字
                        </button>
                      )}
                      <button className="btn btn-xs" onClick={() => postToFrame({ type: 'rs-select-parent' })}>选择上级</button>
                      <button className="btn btn-xs btn-ghost" onClick={clearSelection}>✕ 取消选择</button>
                    </>
                  ) : (
                    <div className="seg" data-testid="scope-seg">
                      <button className={effectiveScope === 'global' ? 'on' : ''} onClick={() => { if (pageOnlySelected) clearSelection(); setScopeMode('global'); }}>
                        整份材料
                      </button>
                      <button className={effectiveScope === 'page' ? 'on' : ''} onClick={() => setScopeMode('page')}>
                        仅第 {pageIndex + 1} 页
                      </button>
                    </div>
                  )}
                </div>
                )}
                {project.type === 'deck' && ((data?.links.length ?? 0) > 0 || newLinks.length > 0) && (
                  <div className="composer-links" data-testid="composer-links">
                    <span className="muted small">关联路演（只读，可用 R1 等指代）：</span>
                    <LinkChips links={data?.links ?? []} />
                    <LinkChips
                      links={newLinks.map((p) => ({ id: p.id, name: p.name, type: p.type, pageCount: p.pageCount }))}
                      onRemove={(lid) => setNewLinks((l) => l.filter((p) => p.id !== lid))}
                      testId="composer-new-links"
                    />
                  </div>
                )}
                <RefFileList files={attachments} onChange={setAttachments} startNo={data?.nextUploadNo} />
                <div className="composer-row">
                  <label className="attach-btn" title="附加参考图片 / PPT / PDF / HTML：图片可嵌入页面或仅作参考，PPT/PDF/HTML 逐页转成图片交给 AI，并可只读查阅原文件">
                    <input
                      type="file"
                      multiple
                      accept={`image/*,${SLIDES_ACCEPT}`}
                      data-testid="attach-input"
                      onChange={(e) => {
                        setAttachments(addFiles(attachments, e.target.files, 'embed'));
                        e.target.value = '';
                      }}
                    />
                    📎
                  </label>
                  {project.type === 'deck' && (
                    <button
                      type="button"
                      className="attach-btn"
                      title="关联其他路演材料或模板：AI 可以只读查阅并引用其中的数据、图表、图片和版式"
                      onClick={() => setPickingLinks(true)}
                      data-testid="link-btn"
                    >
                      🔗
                    </button>
                  )}
                  <textarea
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                        e.preventDefault();
                        send();
                      }
                    }}
                    placeholder={
                      effectiveScope === 'element'
                        ? '描述如何修改选中的元素，例如：把这个标题改成“三年营收增长 5 倍”，字号加大并改用强调色'
                        : effectiveScope === 'page'
                          ? `描述如何修改第 ${pageIndex + 1} 页，例如：改成左右分栏布局，右侧加一个柱状图`
                          : '描述对整份材料的调整，例如：整体换成深色主题；在第 3 页后新增一页竞品对比'
                    }
                    data-testid="prompt-input"
                  />
                  <button className="btn btn-primary send-btn" disabled={!prompt.trim() || sending} onClick={send} data-testid="send-btn">
                    {sending ? (attachments.length ? '上传中…' : '提交中…') : '发送'}
                    <small>⌘/Ctrl + Enter</small>
                  </button>
                </div>
              </div>
            )}
          </section>

          <aside className="side-panel">
            <div className="tabs">
              <button className={tab === 'history' ? 'on' : ''} onClick={() => setTab('history')}>修改历史 <span className="muted">{versions.length}</span>
                {failedJobs.some((j) => !j.retriedBy) && <span className="err-text small"> · {failedJobs.filter((j) => !j.retriedBy).length} 失败</span>}
              </button>
              <button className={tab === 'files' ? 'on' : ''} onClick={() => setTab('files')} data-testid="tab-files">文件</button>
              <button className={tab === 'assets' ? 'on' : ''} onClick={() => setTab('assets')} data-testid="tab-assets">
                素材 <span className="muted">{(data?.assets.length ?? 0) + (data?.links.length ?? 0)}</span>
              </button>
            </div>
            {tab === 'files' ? (
              <FilesPanel
                projectId={project.id}
                versionNo={project.versionNo}
                previewVersionId={preview?.version.id}
                onLocatePage={(pid) => setPageId(pid)}
                onChange={loadProject}
              />
            ) : tab === 'history' ? (
              <HistoryPanel
                versions={versions}
                failedJobs={failedJobs}
                pages={pages}
                onRetry={retry}
                onResume={resume}
                currentVersionNo={project.versionNo}
                previewId={preview?.version.id}
                onPreview={openPreview}
                onRevert={revert}
                onLocate={locateElement}
              />
            ) : (
              <AssetsPanel projectId={project.id} projectType={project.type} assets={data?.assets ?? []} links={data?.links ?? []} onChange={loadProject} />
            )}
          </aside>
        </div>
      )}
      {pickingLinks && (
        <LinkPicker
          excludeId={project.id}
          linked={[...(data?.links ?? []).map((l) => l.id), ...newLinks.map((p) => p.id)]}
          onClose={() => setPickingLinks(false)}
          onPick={(picked) => {
            setNewLinks((l) => [...l, ...picked]);
            setPickingLinks(false);
          }}
        />
      )}
    </div>
  );
}
