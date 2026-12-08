import fs from 'node:fs';
import type { DB } from './db.js';
import { assetPath, assetUrl, chartSpec, copyAsset, fileType, isChart, makeAssetResolver, uploadedAssets, type AssetRow } from './assets.js';
import { assignFileIds, sliceText, type FileTools, type ToolDef, type ToolOutput } from './fileTools.js';
import { cssFiles, fileTree, nameFiles, readmeFromBrief, README } from './files.js';
import { pageText, type DeckDoc } from './deck.js';
import { renderPageImages } from './render.js';
import type { ProjectRow } from './projects.js';

/** Most roadshows one deck can link to. */
export const MAX_LINKS = 8;
const MAX_VIEW = 4;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_OUTLINE_PAGES = 40;

const ASSET_RE = /\/api\/assets\/([A-Za-z0-9_-]{10,40})/g;
const RASTER = /^image\/(png|jpe?g|gif|webp)$/;

export interface LinkedProject {
  /** R + link number: how the model and the user refer to it. */
  rid: string;
  no: number;
  project: ProjectRow;
  linkedBy: number | null;
  linkedAt: number;
}

export class LinkError extends Error {}

/** Link ids from a form field: a JSON array, or ids separated by commas. */
export function parseLinkIds(v: unknown): string[] {
  if (v === undefined || v === null || v === '') return [];
  if (Array.isArray(v)) return v.map(String);
  const s = String(v).trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(s);
    } catch {
      throw new LinkError('关联的路演 id 无效');
    }
    if (!Array.isArray(parsed)) throw new LinkError('关联的路演 id 无效');
    return parsed.map(String);
  }
  return s.split(',').map((x) => x.trim()).filter(Boolean);
}

export function projectLinks(db: DB, projectId: string): LinkedProject[] {
  const rows = db
    .prepare(
      `SELECT p.*, l.link_no AS _no, l.created_by AS _by, l.created_at AS _at
       FROM project_links l JOIN projects p ON p.id = l.linked_id
       WHERE l.project_id = ? ORDER BY l.link_no`,
    )
    .all(projectId) as (ProjectRow & { _no: number; _by: number | null; _at: number })[];
  return rows.map(({ _no, _by, _at, ...project }) => ({ rid: `R${_no}`, no: _no, project, linkedBy: _by, linkedAt: _at }));
}

const docOf = (p: ProjectRow): DeckDoc | null => (p.doc ? (JSON.parse(p.doc) as DeckDoc) : null);

/**
 * The projects `ids` name, checked as link targets for `projectId` (null while the deck is being created):
 * each must exist, have pages, and not be the deck itself. `allow` adds a caller's own rule (access).
 */
export function checkLinkTargets(db: DB, projectId: string | null, ids: unknown, allow?: (p: ProjectRow) => string | undefined): ProjectRow[] {
  if (ids === undefined || ids === null || ids === '') return [];
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id.trim())) throw new LinkError('关联的路演 id 无效');
  const unique = [...new Set(ids.map((id: string) => id.trim()))];
  if (unique.length > MAX_LINKS) throw new LinkError(`最多关联 ${MAX_LINKS} 个路演`);
  return unique.map((id) => {
    const p = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
    if (!p) throw new LinkError(`关联的路演不存在：${id}`);
    if (p.id === projectId) throw new LinkError('不能关联路演自身');
    const denied = allow?.(p);
    if (denied) throw new LinkError(denied);
    if (!docOf(p)?.pages.length) throw new LinkError(`「${p.name}」还没有生成完成，无法关联`);
    return p;
  });
}

/** Links `ids` to deck `projectId` (already linked ones are kept as they are) and returns all its links. */
export function addLinks(db: DB, projectId: string, userId: number | null, ids: unknown, allow?: (p: ProjectRow) => string | undefined): LinkedProject[] {
  const deck = db.prepare('SELECT type FROM projects WHERE id = ?').get(projectId) as { type: string } | undefined;
  if (!deck) throw new LinkError('路演不存在');
  const targets = checkLinkTargets(db, projectId, ids, allow);
  if (targets.length && deck.type !== 'deck') throw new LinkError('只有路演材料可以关联其他路演');
  db.transaction(() => {
    const have = new Set((db.prepare('SELECT linked_id FROM project_links WHERE project_id = ?').all(projectId) as { linked_id: string }[]).map((r) => r.linked_id));
    const fresh = targets.filter((p) => !have.has(p.id));
    if (have.size + fresh.length > MAX_LINKS) throw new LinkError(`最多关联 ${MAX_LINKS} 个路演`);
    const { n } = db.prepare('SELECT COALESCE(MAX(link_no), 0) AS n FROM project_links WHERE project_id = ?').get(projectId) as { n: number };
    const insert = db.prepare('INSERT INTO project_links (project_id, linked_id, link_no, created_by, created_at) VALUES (?, ?, ?, ?, ?)');
    fresh.forEach((p, i) => insert.run(projectId, p.id, n + i + 1, userId, Date.now()));
  })();
  return projectLinks(db, projectId);
}

export function removeLink(db: DB, projectId: string, linkedId: string): boolean {
  return db.prepare('DELETE FROM project_links WHERE project_id = ? AND linked_id = ?').run(projectId, linkedId).changes > 0;
}

const typeLabel = (p: ProjectRow) => (p.type === 'template' ? '模板' : '路演材料');

interface LinkedImage {
  path: string;
  row: AssetRow;
  pages: number[];
}

interface LinkedFile {
  path: string;
  kind: 'readme' | 'css' | 'page';
  text: string;
  page?: number;
  title?: string;
}

interface Snapshot {
  link: LinkedProject;
  doc: DeckDoc;
  files: LinkedFile[];
  images: LinkedImage[];
  uploads: Map<string, AssetRow>;
}

const EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
};
const stripIds = (html: string) => html.replace(/\s(?:data-eid|data-page-id)="[^"]*"/g, '');

/** The linked project as the files the model can read: README, styles, pages, the images they use and its uploads. */
function snapshot(db: DB, link: LinkedProject): Snapshot {
  const p = link.project;
  const raw = docOf(p) ?? { title: p.name, width: 1920, height: 1080, head: '', css: '', pages: [] };
  const doc: DeckDoc = { ...raw, pages: nameFiles(raw.pages), readme: raw.readme || readmeFromBrief(p.type, p.name, JSON.parse(p.meta || '{}').brief) };
  const files: LinkedFile[] = [{ path: README, kind: 'readme', text: doc.readme! }];
  for (const f of cssFiles(doc.css)) files.push({ path: f.path, kind: 'css', text: f.css });
  const tree = fileTree(doc).filter((e) => e.kind === 'page');
  doc.pages.forEach((pg, i) => files.push({ path: pg.file!, kind: 'page', text: stripIds(pg.html), page: i + 1, title: tree[i]?.title }));

  const used = new Map<string, Set<number>>();
  const note = (text: string, page: number) => {
    for (const [, id] of text.matchAll(ASSET_RE)) {
      if (!used.has(id)) used.set(id, new Set());
      if (page) used.get(id)!.add(page);
    }
  };
  note(doc.css, 0);
  doc.pages.forEach((pg, i) => note(pg.html, i + 1));
  const get = db.prepare('SELECT * FROM assets WHERE id = ?');
  const images: LinkedImage[] = [];
  for (const [id, pages] of used) {
    const row = get.get(id) as AssetRow | undefined;
    if (!row || row.kind !== 'image') continue;
    images.push({ path: `assets/${id}${EXT[row.mime] ?? ''}`, row, pages: [...pages].sort((a, b) => a - b) });
  }
  return { link, doc, files, images, uploads: assignFileIds(uploadedAssets(db, p.id), `${link.rid}-`) };
}

/** The uploads of every linked project, keyed R1-F1…, for the file tools. */
export function linkedUploads(db: DB, links: LinkedProject[]): Map<string, AssetRow> {
  const out = new Map<string, AssetRow>();
  for (const l of links) for (const [k, v] of assignFileIds(uploadedAssets(db, l.project.id), `${l.rid}-`)) out.set(k, v);
  return out;
}

const describeImage = (row: AssetRow) => (isChart(row) ? '图表' : row.origin === 'logo' ? 'Logo' : row.origin === 'copy' ? '图片' : '上传图片');

export const LINK_TOOL_DEFS: ToolDef[] = [
  {
    type: 'function',
    function: {
      name: 'list_linked_roadshows',
      description:
        '列出用户关联的其他路演（只读）。不传 roadshow 时返回全部关联路演概况；传 roadshow（如 R1）时返回该路演的全部文件：README.md、styles/*.css、pages/*.html（含页码与标题）、页面用到的图片（assets/…，含地址与所在页），以及它上传的参考文件（R1-F1 等，可用 read_text/view_page 等文件工具读取）。',
      parameters: { type: 'object', properties: { roadshow: { type: 'string', description: '关联路演编号，如 R1（也可以写名称）' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_linked_file',
      description:
        '分段读取关联路演中的文件（只读）：README.md、styles/*.css、pages/*.html 源码（也可以用 page 指定页码），或 assets/ 下的图片（位图作为图片提供给你，SVG 返回源码）。要复用图片、图表时可直接使用其 /api/assets/… 地址，保存时系统会复制到当前路演。',
      parameters: {
        type: 'object',
        properties: {
          roadshow: { type: 'string', description: '关联路演编号，如 R1' },
          path: { type: 'string', description: '文件路径，如 README.md、styles/theme.css、pages/03-market.html、assets/xxx.png' },
          page: { type: 'integer', description: '页码（从 1 开始），代替 path 读取该页 HTML' },
          offset: { type: 'integer' },
          max_chars: { type: 'integer' },
        },
        required: ['roadshow'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'view_linked_page',
      description: `查看关联路演某几页的渲染截图及页面文字（最多 ${MAX_VIEW} 页），截图会紧随工具结果提供给你。`,
      parameters: {
        type: 'object',
        properties: {
          roadshow: { type: 'string', description: '关联路演编号，如 R1' },
          page: { type: 'integer', description: '页码，从 1 开始' },
          pages: { type: 'array', items: { type: 'integer' }, description: `多个页码（可选，最多 ${MAX_VIEW} 页）` },
        },
        required: ['roadshow'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_linked_roadshows',
      description: '在关联路演的 README、样式和每页内容（文字与 HTML 源码）中搜索关键词（不区分大小写），返回所在路演、文件、页码和片段。关联路演上传的文件请用 search_files 搜索。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要搜索的关键词' },
          roadshow: { type: 'string', description: '只在该关联路演中搜索（可选）' },
          max_results: { type: 'integer' },
        },
        required: ['query'],
      },
    },
  },
];

/** The link `raw` names: R1, 1, #1, or (a unique part of) its name. */
export function resolveLink(links: LinkedProject[], raw: unknown): LinkedProject {
  const asked = String(raw ?? '').trim();
  const ref = asked.normalize('NFKC').replace(/^[「『"'“《【]+|[」』"'”》】]+$/g, '').trim();
  const avail = () => links.map((l) => `${l.rid}「${l.project.name}」`).join('、') || '（无）';
  const m = ref.match(/^(?:r|#|路演)?\s*(\d{1,3})$/i);
  if (m) {
    const l = links.find((x) => x.no === Number(m[1]));
    if (l) return l;
    throw new Error(`没有编号为 ${asked} 的关联路演，可用：${avail()}`);
  }
  const lower = ref.toLowerCase();
  const exact = links.filter((l) => l.project.name.toLowerCase() === lower || l.project.id === ref);
  if (exact.length === 1) return exact[0];
  const part = lower ? links.filter((l) => l.project.name.toLowerCase().includes(lower)) : [];
  if (part.length === 1) return part[0];
  throw new Error(`${part.length > 1 ? `有 ${part.length} 个关联路演符合「${asked}」` : `没有关联路演「${asked}」`}，可用：${avail()}`);
}

const dataUrl = (mime: string, buf: Buffer) => `data:${mime};base64,${buf.toString('base64')}`;

function snippet(text: string, at: number, len: number) {
  const s = Math.max(0, at - 60);
  return `${s > 0 ? '…' : ''}${text.slice(s, at + len + 80).replace(/\s+/g, ' ')}${at + len + 80 < text.length ? '…' : ''}`;
}

/** Read-only tools over the linked projects; nothing here can change them. */
export function createLinkTools(db: DB, links: LinkedProject[]): FileTools {
  const cache = new Map<string, Snapshot>();
  const snap = (l: LinkedProject) => {
    if (!cache.has(l.rid)) cache.set(l.rid, snapshot(db, l));
    return cache.get(l.rid)!;
  };
  const name = (l: LinkedProject) => `${l.rid}「${l.project.name}」`;
  const pageNo = (s: Snapshot, v: unknown) => {
    const n = Math.floor(Number(v));
    if (!(n >= 1 && n <= s.doc.pages.length)) throw new Error(`${name(s.link)} 共 ${s.doc.pages.length} 页，没有第 ${v} 页`);
    return n;
  };

  const tools: Record<string, (args: Record<string, unknown>) => Promise<ToolOutput>> = {
    async list_linked_roadshows(args) {
      if (args.roadshow === undefined || args.roadshow === null || args.roadshow === '') {
        return {
          content: JSON.stringify(
            links.map((l) => {
              const s = snap(l);
              return {
                roadshow: l.rid,
                name: l.project.name,
                type: typeLabel(l.project),
                size: `${s.doc.width}×${s.doc.height}`,
                pages: s.doc.pages.length,
                version: l.project.version_no,
                updated_at: new Date(l.project.updated_at).toISOString(),
                images: s.images.length,
                uploads: [...s.uploads.keys()],
              };
            }),
            null,
            1,
          ),
        };
      }
      const s = snap(resolveLink(links, args.roadshow));
      return {
        content: JSON.stringify(
          {
            roadshow: s.link.rid,
            name: s.link.project.name,
            type: typeLabel(s.link.project),
            size: `${s.doc.width}×${s.doc.height}`,
            files: s.files.map((f) => ({ path: f.path, ...(f.page ? { page: f.page, title: f.title } : {}), chars: f.text.length })),
            images: s.images.map((i) => ({ path: i.path, url: assetUrl(i.row.id), kind: describeImage(i.row), name: i.row.filename, ...(i.pages.length ? { pages: i.pages } : { used_in: 'css' }) })),
            uploads: [...s.uploads].map(([id, r]) => ({ file_id: id, name: r.filename, type: fileType(r), text_chars: (r.extracted_text ?? '').length })),
          },
          null,
          1,
        ),
      };
    },

    async read_linked_file(args) {
      const s = snap(resolveLink(links, args.roadshow));
      if (args.page !== undefined && args.page !== null && args.page !== '') {
        const f = s.files.find((x) => x.page === pageNo(s, args.page))!;
        return { content: sliceText(f.text, args.offset, args.max_chars, `${name(s.link)} ${f.path}（第 ${f.page} 页，只读）`) };
      }
      const want = String(args.path ?? '')
        .trim()
        .replace(/^(?:\.\/|\/)+/, '');
      if (!want) throw new Error('请指定 path 或 page');
      const f = s.files.find((x) => x.path.toLowerCase() === want.toLowerCase());
      if (f) return { content: sliceText(f.text, args.offset, args.max_chars, `${name(s.link)} ${f.path}${f.page ? `（第 ${f.page} 页）` : ''}（只读）`) };
      const id = want.match(/^(?:api\/)?assets\/([A-Za-z0-9_-]{10,40})/)?.[1];
      const img = id && s.images.find((i) => i.row.id === id);
      if (img) {
        const url = assetUrl(img.row.id);
        const where = img.pages.length ? `用于第 ${img.pages.join('、')} 页` : '用于样式';
        if (!fs.existsSync(assetPath(img.row.id))) throw new Error(`${img.path} 文件已丢失`);
        const buf = fs.readFileSync(assetPath(img.row.id));
        if (RASTER.test(img.row.mime) && buf.length <= MAX_IMAGE_BYTES) {
          return { content: `${name(s.link)} ${img.path}（${describeImage(img.row)}，${where}，地址 ${url}），图片见下一条消息。`, images: [{ label: `${s.link.rid} ${img.path}`, url: dataUrl(img.row.mime, buf) }] };
        }
        const spec = isChart(img.row) ? `\n图表参数：${chartSpec(img.row)}` : '';
        return { content: sliceText(buf.toString('utf8'), args.offset, args.max_chars, `${name(s.link)} ${img.path}（${describeImage(img.row)}，${where}，地址 ${url}）${spec}\n`) };
      }
      throw new Error(`${name(s.link)} 中没有 ${want}，可读取：${[...s.files.map((x) => x.path), ...s.images.map((i) => i.path)].join('、')}`);
    },

    async view_linked_page(args) {
      const s = snap(resolveLink(links, args.roadshow));
      const asked = Array.isArray(args.pages) && args.pages.length ? args.pages : [args.page ?? 1];
      const nums = [...new Set(asked.map((v) => pageNo(s, v)))];
      if (nums.length > MAX_VIEW) throw new Error(`一次最多查看 ${MAX_VIEW} 页`);
      const ids = nums.map((n) => s.doc.pages[n - 1].id);
      const shots = await renderPageImages(s.doc, makeAssetResolver(db), { pageIds: ids, type: 'jpeg', scale: Math.min(1, 1000 / Math.max(s.doc.width, s.doc.height)) });
      const shot = new Map(shots.map((x) => [x.pageId, x.image]));
      return {
        content: nums
          .map((n) => {
            const f = s.files.find((x) => x.page === n)!;
            const imgs = s.images.filter((i) => i.pages.includes(n)).map((i) => `${i.path}（${assetUrl(i.row.id)}）`);
            return `${name(s.link)} 第 ${n}/${s.doc.pages.length} 页 ${f.path}${shot.has(ids[nums.indexOf(n)]) ? '，截图见下一条消息' : '（截图失败）'}。该页文字：\n${pageText(s.doc.pages[n - 1]) || '（无）'}${imgs.length ? `\n该页图片：${imgs.join('、')}` : ''}`;
          })
          .join('\n\n'),
        images: nums.filter((n) => shot.has(s.doc.pages[n - 1].id)).map((n) => ({ label: `${s.link.rid} 第 ${n} 页`, url: dataUrl('image/jpeg', shot.get(s.doc.pages[n - 1].id)!) })),
      };
    },

    async search_linked_roadshows(args) {
      const q = String(args.query ?? '').trim();
      if (!q) throw new Error('请提供 query');
      const lower = q.toLowerCase();
      const max = Math.min(50, Math.max(1, Math.floor(Number(args.max_results) || 20)));
      const scope = args.roadshow ? [resolveLink(links, args.roadshow)] : links;
      const hits: string[] = [];
      let total = 0;
      for (const l of scope) {
        const s = snap(l);
        for (const f of s.files) {
          const texts = f.page ? [pageText(s.doc.pages[f.page - 1]), f.text] : [f.text];
          for (const [i, text] of texts.entries()) {
            let at = text.toLowerCase().indexOf(lower);
            let found = false;
            while (at >= 0) {
              total++;
              found = true;
              if (hits.length < max) hits.push(`${l.rid} ${f.path}${f.page ? `（第 ${f.page} 页${i ? '源码' : '文字'}）` : ''}：${snippet(text, at, q.length)}`);
              at = text.toLowerCase().indexOf(lower, at + q.length);
            }
            if (found) break;
          }
        }
      }
      if (!total) return { content: `关联路演中没有找到「${q}」` };
      return { content: `找到 ${total} 处「${q}」${total > hits.length ? `（显示前 ${hits.length} 处）` : ''}：\n${hits.join('\n')}` };
    },
  };

  return {
    defs: LINK_TOOL_DEFS,
    async execute(toolName, args) {
      const fn = tools[toolName];
      if (!fn) throw new Error(`未知工具：${toolName}`);
      return fn(args);
    },
  };
}

/** Prompt block naming the linked projects, their pages and uploads, and how to use them. */
export function linksNote(db: DB, links: LinkedProject[], attached: string[] = []): string {
  if (!links.length) return '';
  const pick = new Set(attached);
  const blocks = links.map((l) => {
    const s = snapshot(db, l);
    const pages = s.files.filter((f) => f.kind === 'page');
    const outline = pages
      .slice(0, MAX_OUTLINE_PAGES)
      .map((f) => `  ${f.page}. ${f.path}${f.title ? ` ${f.title}` : ''}`)
      .join('\n');
    const more = pages.length > MAX_OUTLINE_PAGES ? `\n  …共 ${pages.length} 页` : '';
    const uploads = [...s.uploads].map(([id, r]) => `${id}「${r.filename}」`).join('、');
    const focus = pick.has(l.project.id) ? '（本次修改指定参考）' : '';
    return `${l.rid}「${l.project.name}」${focus}：${typeLabel(l.project)}，${s.doc.width}×${s.doc.height}，${s.doc.pages.length} 页，${s.images.length} 张页面图片\n${outline}${more}${uploads ? `\n  上传的参考文件：${uploads}` : ''}`;
  });
  return `【关联的路演（只读）】
用户关联了以下路演，新内容可能需要引用其中的数据、文字、图表、图片或版式：
${blocks.join('\n')}
- 用 list_linked_roadshows / read_linked_file / view_linked_page / search_linked_roadshows 查看它们的 README、样式、每页 HTML、截图和图片；它们上传的文件用 R1-F1 这样的编号配合 read_text、view_page 等文件工具读取。
- 关联路演只读：工具无法修改它们，你的修改只作用于当前路演。用户说"R1""某某路演"或其名称时指的就是对应的关联路演。
- 复用其中的图片、图表可直接使用 /api/assets/… 地址；复用版式、组件时把需要的 CSS 和 HTML 改写进当前路演的文件，使其与当前路演的风格一致，不要引用对方的文件路径。
- 引用数据时以关联路演中的原文为准，不要编造；关联路演与当前需求冲突时以当前需求为准。`;
}

/**
 * `doc` with every image it uses from a linked project copied into `projectId`, so the deck keeps
 * working when the linked project changes or is deleted.
 */
export function adoptLinkedAssets(db: DB, projectId: string, userId: number | null, doc: DeckDoc): DeckDoc {
  const links = projectLinks(db, projectId);
  if (!links.length) return doc;
  const from = new Set(links.map((l) => l.project.id));
  const texts = [doc.css, doc.readme ?? '', ...doc.pages.map((p) => p.html)];
  const swaps = new Map<string, string>();
  const get = db.prepare('SELECT * FROM assets WHERE id = ?');
  for (const t of texts) {
    for (const [, id] of t.matchAll(ASSET_RE)) {
      if (swaps.has(id)) continue;
      const row = get.get(id) as AssetRow | undefined;
      if (!row?.project_id || !from.has(row.project_id) || row.kind === 'document' || !fs.existsSync(assetPath(id))) continue;
      swaps.set(id, copyAsset(db, projectId, userId, row).id);
    }
  }
  if (!swaps.size) return doc;
  const swap = (s: string) => s.replace(ASSET_RE, (m, id: string) => (swaps.has(id) ? assetUrl(swaps.get(id)!) : m));
  return { ...doc, css: swap(doc.css), readme: doc.readme === undefined ? undefined : swap(doc.readme), pages: doc.pages.map((p) => ({ ...p, html: swap(p.html) })) };
}
