import { fileSize } from '../lib/format';

export type AssetRole = 'embed' | 'reference';

export interface RefFile {
  file: File;
  role: AssetRole;
}

export const SLIDES_ACCEPT = '.ppt,.pptx,.pps,.ppsx,.odp,.key,.pdf,.html,.htm';
export const TEXT_ACCEPT = '.txt,.md,.csv,.json,.xml,.yaml,.yml,.doc,.docx';
export const MAX_REF_FILES = 12;

export const isImageFile = (f: File) => f.type.startsWith('image/');
export const isSlidesFile = (f: File) => /\.(pptx?|ppsx?|potx?|odp|key|pdf|docx?|odt|html?)$/i.test(f.name);

export function addFiles(list: RefFile[], picked: FileList | null, defaultRole: AssetRole): RefFile[] {
  const added = Array.from(picked ?? []).map((file) => ({ file, role: isImageFile(file) ? defaultRole : ('reference' as AssetRole) }));
  return [...list, ...added].slice(0, MAX_REF_FILES);
}

/** Uploads files to a project's assets in one request, so their upload numbers follow the pick order; returns the new asset ids in that order. */
export async function uploadRefFiles(
  post: (url: string, body: FormData) => Promise<{ assets: { id: string }[] }>,
  projectId: string,
  files: RefFile[],
): Promise<string[]> {
  if (!files.length) return [];
  const fd = new FormData();
  fd.append('fileRoles', JSON.stringify(files.map((f) => f.role)));
  files.forEach((f) => fd.append('files', f.file, f.file.name));
  const r = await post(`/api/projects/${projectId}/assets`, fd);
  return r.assets.map((a) => a.id);
}

/** `startNo`: the upload number the first file will get (文件 N), shown so users can refer to the files by number. */
export function RefFileList({ files, onChange, startNo }: { files: RefFile[]; onChange: (files: RefFile[]) => void; startNo?: number }) {
  if (!files.length) return null;
  return (
    <ul className="file-list ref-files" data-testid="ref-file-list">
      {files.map((f, i) => (
        <li key={`${f.file.name}-${i}`}>
          {startNo !== undefined && (
            <b className="file-no" title={`上传后是文件 ${startNo + i}：可在要求中写「文件 ${startNo + i}」「第 ${startNo + i} 个文件」或文件名来指代它`}>
              文件 {startNo + i}
            </b>
          )}
          <span className="ref-name" title={f.file.name}>
            {isImageFile(f.file) ? '🖼' : isSlidesFile(f.file) ? '📊' : '📄'} {f.file.name}
          </span>
          <small>{fileSize(f.file.size)}</small>
          {isImageFile(f.file) ? (
            <span className="seg seg-xs" data-testid="role-toggle">
              {(['embed', 'reference'] as const).map((r) => (
                <button
                  type="button"
                  key={r}
                  className={f.role === r ? 'on' : ''}
                  onClick={() => onChange(files.map((x, j) => (j === i ? { ...x, role: r } : x)))}
                  title={r === 'embed' ? 'AI 可以把这张图片放进页面' : 'AI 只参考它的风格/版式/内容，不放进页面'}
                >
                  {r === 'embed' ? '嵌入页面' : '仅参考'}
                </button>
              ))}
            </span>
          ) : isSlidesFile(f.file) ? (
            <span className="tag" title="每一页会被导出为图片交给模型参考，同时提取文字；原始文件可由模型按需只读查阅">逐页转图片参考</span>
          ) : (
            <span className="tag">提取文字</span>
          )}
          <button type="button" className="icon-btn" onClick={() => onChange(files.filter((_, j) => j !== i))} title="移除">✕</button>
        </li>
      ))}
    </ul>
  );
}
