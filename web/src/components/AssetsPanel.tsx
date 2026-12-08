import { useState } from 'react';
import { api } from '../api';
import type { Asset, LinkedRoadshow, ProjectType } from '../types';
import { fileSize } from '../lib/format';
import { useToast } from './Toast';
import { SLIDES_ACCEPT, TEXT_ACCEPT } from './RefFiles';
import { LinkChips, LinkPicker } from './LinkPicker';

const ORIGIN_LABELS: Record<string, string> = { chart: 'AI 绘制的图表', logo: 'AI 找到的 Logo', copy: '取自关联路演' };

interface Props {
  projectId: string;
  projectType: ProjectType;
  assets: Asset[];
  links: LinkedRoadshow[];
  onChange: () => void;
}

export function AssetsPanel({ projectId, projectType, assets, links, onChange }: Props) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [role, setRole] = useState<'embed' | 'reference'>('embed');
  const [picking, setPicking] = useState(false);
  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    try {
      const fd = new FormData();
      fd.append('role', role);
      Array.from(files).forEach((f) => fd.append('files', f, f.name));
      await api.post(`/api/projects/${projectId}/assets`, fd);
      toast('素材已上传，可在修改要求中用「文件 N」或文件名让 AI 使用它们', 'success');
      onChange();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const remove = async (a: Asset) => {
    if (!confirm(`删除素材「${a.filename}」？已引用它的页面将无法显示该图片。`)) return;
    await api.del(`/api/projects/${projectId}/assets/${a.id}`).catch((e) => toast(e.message, 'error'));
    onChange();
  };
  const link = async (ids: string[]) => {
    setPicking(false);
    try {
      await api.post(`/api/projects/${projectId}/links`, { projectIds: ids });
      toast('已关联：在修改要求中可以用 R1、R2 或名称让 AI 引用它们的内容', 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    }
    onChange();
  };
  const unlink = async (id: string) => {
    const l = links.find((x) => x.id === id);
    if (!confirm(`取消关联「${l?.name ?? ''}」？已经引用到本材料的内容不受影响。`)) return;
    await api.del(`/api/projects/${projectId}/links/${id}`).catch((e) => toast(e.message, 'error'));
    onChange();
  };
  return (
    <div className="assets">
      {projectType === 'deck' && (
        <div className="panel-section" data-testid="links-section">
          <h4>
            关联的路演（只读）<span className="muted">{links.length}</span>
            <span className="spacer" />
            <button className="btn btn-xs" onClick={() => setPicking(true)} data-testid="panel-add-link">＋ 关联</button>
          </h4>
          {links.length ? (
            <LinkChips links={links} onRemove={unlink} testId="panel-link-chips" />
          ) : (
            <div className="muted small">关联其他路演材料或模板后，AI 可以只读查阅并引用其中的数据、图表、图片和版式</div>
          )}
        </div>
      )}
      <label className="file-drop compact">
        <input type="file" multiple accept={`image/*,${SLIDES_ACCEPT},${TEXT_ACCEPT}`} onChange={(e) => { upload(e.target.files); e.target.value = ''; }} disabled={busy} />
        <span>{busy ? '上传并处理中…' : '＋ 上传素材'}</span>
        <small>PPT/PDF/HTML 逐页转图片并提取文字；大文件由 AI 按需只读查阅原文</small>
      </label>
      <div className="row gap small asset-role">
        <span className="muted">图片用途：</span>
        <span className="seg seg-xs">
          <button type="button" className={role === 'embed' ? 'on' : ''} onClick={() => setRole('embed')}>嵌入页面</button>
          <button type="button" className={role === 'reference' ? 'on' : ''} onClick={() => setRole('reference')}>仅参考</button>
        </span>
      </div>
      {assets.length === 0 ? (
        <div className="panel-empty muted">暂无素材</div>
      ) : (
        <ul className="asset-list" data-testid="asset-list">
          {assets.map((a) => (
            <li key={a.id}>
              {a.kind === 'image' ? (
                <img src={a.url} alt="" />
              ) : a.slideCount ? (
                <img src={a.slideUrls[0]} alt="" title={`${a.slideCount} 页`} />
              ) : (
                <div className="doc-icon">📄</div>
              )}
              <div className="asset-info">
                <div className="asset-name" title={a.filename}>
                  {a.uploadNo ? (
                    <b className="file-no" title={`在修改要求中写「文件 ${a.uploadNo}」「第 ${a.uploadNo} 个文件」或文件名来指代它`}>文件 {a.uploadNo}</b>
                  ) : null}{' '}
                  {a.filename}
                </div>
                <div className="muted small">
                  {fileSize(a.size)}
                  {a.origin && ORIGIN_LABELS[a.origin] ? ` · ${ORIGIN_LABELS[a.origin]}` : ''}
                  {a.kind === 'image' && (a.role === 'reference' ? ' · 仅参考' : ' · 可嵌入')}
                  {a.kind === 'document' && (a.slideCount ? ` · ${a.slideCount} 页图片` : '')}
                  {a.kind === 'document' && (a.hasText ? ' · 已提取文字' : ' · 无文字')}
                </div>
              </div>
              <button className="icon-btn" onClick={() => remove(a)} title="删除">✕</button>
            </li>
          ))}
        </ul>
      )}
      {picking && <LinkPicker excludeId={projectId} linked={links.map((l) => l.id)} onClose={() => setPicking(false)} onPick={(p) => link(p.map((x) => x.id))} />}
    </div>
  );
}
