import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { startMockLlm, type MockCall } from './mockLlm.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-links-'));
process.env.DATA_DIR = tmp;

const PNG_1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const REF_HTML =
  '<html><head><style>.slide{width:1280px;height:720px;background:#123;color:#fff}</style></head><body>' +
  '<section class="slide"><h1>参考网页第 1 页 HTML-PAGE-ONE</h1></section><section class="slide"><h1>参考网页第 2 页</h1></section></body></html>';

let app: FastifyInstance;
let db: import('../src/db.js').DB;
let mock: Awaited<ReturnType<typeof startMockLlm>>;
let cookie = '';

type Upload = { filename: string; type: string; data: Buffer };

function multipart(fields: Record<string, string>, files: Upload[]) {
  const boundary = '----rs' + Math.random().toString(16).slice(2);
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) {
    parts.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`),
      f.data,
      Buffer.from('\r\n'),
    );
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, cookie } };
}

async function req(method: string, url: string, payload?: unknown) {
  const res = await app.inject({ method: method as any, url, payload: payload as any, headers: { cookie } });
  let json: any = null;
  try {
    json = res.json();
  } catch {
    /* binary */
  }
  return { status: res.statusCode, json, res };
}

async function postForm(url: string, fields: Record<string, string>, files: Upload[] = []) {
  const mp = multipart(fields, files);
  const r = await app.inject({ method: 'POST', url, payload: mp.payload, headers: mp.headers });
  return { status: r.statusCode, json: r.json() };
}

async function waitJob(id: string) {
  for (let i = 0; i < 400; i++) {
    const { json } = await req('GET', `/api/jobs/${id}`);
    if (json.job.status === 'done' || json.job.status === 'error') return json.job;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('job timeout');
}

const row = (id: string) => db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as any;
const toolResults = (c: MockCall) => c.body.messages.filter((m: any) => m.role === 'tool').map((m: any) => String(m.content));
const toolImages = (c: MockCall) =>
  c.body.messages
    .filter((m: any) => m.role === 'user' && Array.isArray(m.content) && m.content[0]?.text?.includes('工具调用返回的图片'))
    .flatMap((m: any) => m.content.filter((p: any) => p.type === 'image_url').map((p: any) => p.image_url.url as string));

let templateId = '';

beforeAll(async () => {
  mock = await startMockLlm();
  const { openDb } = await import('../src/db.js');
  const { buildApp } = await import('../src/app.js');
  db = openDb(path.join(tmp, 'test.db'));
  app = await buildApp(db, { serveWeb: false });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'admin123' } });
  cookie = String(login.headers['set-cookie']).split(';')[0];
  await req('POST', '/api/llm/endpoints', { name: 'mock', baseUrl: mock.url, apiKey: 'good-key', model: 'mock-vision' });
  const t = await req('POST', '/api/projects', { type: 'template', name: '蓝色模板', style: '蓝色简洁', pageCount: '3' });
  templateId = t.json.project.id;
  expect((await waitJob(t.json.job.id)).status).toBe('done');
});

afterAll(async () => {
  await app?.close();
  const { closeBrowser } = await import('../src/render.js');
  await closeBrowser();
  await mock?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('file references', () => {
  const asset = (n: number | null, filename: string, extra: Record<string, unknown> = {}) =>
    ({ id: `id-${filename}`, filename, upload_no: n, mime: 'text/plain', kind: 'document', origin: 'upload', ...extra }) as any;

  it('ids follow the upload number, with gaps kept and unnumbered rows given free numbers', async () => {
    const { assignFileIds } = await import('../src/fileTools.js');
    const ids = assignFileIds([asset(1, 'a.txt'), asset(3, 'c.txt'), asset(null, 'old.txt'), asset(null, 'old2.txt')]);
    expect([...ids].map(([k, r]) => [k, r.filename])).toEqual([
      ['F1', 'a.txt'],
      ['F3', 'c.txt'],
      ['F2', 'old.txt'],
      ['F4', 'old2.txt'],
    ]);
    expect([...assignFileIds([asset(2, 'x.png')], 'R1-').keys()]).toEqual(['R1-F2']);
  });

  it('resolves numbers in the forms users write them, file names, and uploads of linked roadshows', async () => {
    const { resolveFileRef } = await import('../src/fileTools.js');
    const files = new Map([
      ['F1', asset(1, '2024 年报.pdf')],
      ['F2', asset(2, 'logo.png')],
      ['F3', asset(3, 'logo-dark.png')],
      ['F10', asset(10, 'Market Data.xlsx')],
      ['R1-F1', asset(1, '竞品分析.pptx')],
      ['R2-F1', asset(1, 'logo.png')],
    ]);
    for (const [ref, id] of [
      ['F2', 'F2'],
      ['f2', 'F2'],
      ['2', 'F2'],
      ['#2', 'F2'],
      ['文件2', 'F2'],
      ['附件 2', 'F2'],
      ['第2个文件', 'F2'],
      ['第 2 个上传的文件', 'F2'],
      ['file 2', 'F2'],
      ['Ｆ２', 'F2'],
      ['10', 'F10'],
      ['「logo.png」', 'F2'],
      ['LOGO.PNG', 'F2'],
      ['2024 年报', 'F1'],
      ['年报', 'F1'],
      ['market data', 'F10'],
      ['R1-F1', 'R1-F1'],
      ['r1 f1', 'R1-F1'],
      ['R1:1', 'R1-F1'],
      ['R2-logo.png', 'R2-F1'],
      ['竞品分析', 'R1-F1'],
    ]) {
      expect(resolveFileRef(files, ref), ref).toBe(id);
    }
    expect(() => resolveFileRef(files, 'F99')).toThrow(/没有编号为 F99 的文件，可用编号：F1「2024 年报\.pdf」/);
    expect(() => resolveFileRef(files, 'R1-F2')).toThrow(/没有编号为 R1-F2 的文件，可用编号：R1-F1「竞品分析\.pptx」$/);
    expect(() => resolveFileRef(files, 'png')).toThrow(/有 2 个文件符合「png」：F2「logo\.png」、F3「logo-dark\.png」，请用编号指定/);
    expect(() => resolveFileRef(files, '预算表')).toThrow(/没有名为「预算表」的文件/);
  });

  it('finds the uploads a request names, without mistaking colours, counts or other numbers for them', async () => {
    const { mentionedFiles } = await import('../src/fileTools.js');
    const files = new Map([
      ['F1', asset(1, 'report.pdf')],
      ['F2', asset(2, 'team-photo.png')],
      ['F3', asset(3, 'x.csv')],
      ['R1-F1', asset(1, 'linked.pdf', { id: 'linked' })],
    ]);
    const m = (t: string) => mentionedFiles(t, files).map((id) => id.replace('id-', ''));
    expect(m('把文件 2 放到封面')).toEqual(['team-photo.png']);
    expect(m('参考第3个文件的数据，并使用附件1')).toEqual(['report.pdf', 'x.csv']);
    expect(m('use file 3 and F1')).toEqual(['report.pdf', 'x.csv']);
    expect(m('用 #2 替换团队照片')).toEqual(['team-photo.png']);
    expect(m('按 report.pdf 和 team-photo 更新')).toEqual(['report.pdf', 'team-photo.png']);
    expect(m('主色改成 #1e40af，标题 2 行，上传 3 张图，F2F 会议，R1-F1 的表格，第 2 页')).toEqual([]);
    expect(m('文件 9 不存在')).toEqual([]);
  });
});

describe('upload numbers', () => {
  let deckId = '';

  it('numbers uploads in the order picked, across roles, and never reuses a number', async () => {
    const r = await postForm(
      '/api/projects',
      { type: 'deck', name: '编号测试', templateId, content: '内容', fileRoles: JSON.stringify(['reference', 'embed', 'reference']) },
      [
        { filename: 'mood.png', type: 'image/png', data: PNG_1x1 },
        { filename: 'logo.png', type: 'image/png', data: PNG_1x1 },
        { filename: 'notes.txt', type: 'text/plain', data: Buffer.from('备注') },
      ],
    );
    expect(r.status).toBe(200);
    deckId = r.json.project.id;
    expect((await waitJob(r.json.job.id)).status).toBe('done');
    const plan = [...mock.calls].reverse().find((c) => c.text.includes('本次只输出 README.md 与样式文件') && c.text.includes('编号测试'))!;
    expect(plan.text).toMatch(/F1\. 参考图「mood\.png」［file_id=F1］/);
    expect(plan.text).toMatch(/F2\. 图片「logo\.png」［file_id=F2］/);
    expect(plan.text).toMatch(/F3\. 文件「notes\.txt」［file_id=F3］/);
    expect(plan.text).toContain('「第 2 个文件」');

    // Both roles in one request keep the order they were picked in.
    const up = await postForm(`/api/projects/${deckId}/assets`, { fileRoles: JSON.stringify(['embed', 'reference']) }, [
      { filename: 'chart.png', type: 'image/png', data: PNG_1x1 },
      { filename: 'ref.png', type: 'image/png', data: PNG_1x1 },
    ]);
    expect(up.json.assets.map((a: any) => [a.fileId, a.uploadNo, a.role])).toEqual([
      ['F4', 4, 'embed'],
      ['F5', 5, 'reference'],
    ]);
    expect((await req('DELETE', `/api/projects/${deckId}/assets/${up.json.assets[1].id}`)).status).toBe(200);
    const again = await postForm(`/api/projects/${deckId}/assets`, { role: 'reference' }, [{ filename: 'new.png', type: 'image/png', data: PNG_1x1 }]);
    expect(again.json.assets[0]).toMatchObject({ fileId: 'F6', role: 'reference', origin: 'upload' });
    const p = (await req('GET', `/api/projects/${deckId}`)).json;
    expect(p.assets.map((a: any) => a.fileId)).toEqual(['F1', 'F2', 'F3', 'F4', 'F6']);
    expect(p.links).toEqual([]);
  });

  it('charts, logos and copies are not numbered, and older uploads were numbered by the migration', async () => {
    const { saveAsset } = await import('../src/assets.js');
    const chart = await saveAsset(db, deckId, 1, 'chart.svg', 'image/svg+xml', Buffer.from('<svg/>'), 'embed', 'chart');
    expect(chart.upload_no).toBeNull();
    const next = await saveAsset(db, deckId, 1, 'later.txt', 'text/plain', Buffer.from('x'));
    expect(next.upload_no).toBe(7);

    // The migration numbers the uploads of existing projects by upload time, skipping charts.
    const { default: Database } = await import('better-sqlite3');
    const { MIGRATIONS, openDb } = await import('../src/db.js');
    const file = path.join(tmp, 'legacy.db');
    const old = new Database(file);
    old.exec('CREATE TABLE _migrations (version INTEGER PRIMARY KEY)');
    MIGRATIONS.slice(0, -1).forEach((sql, i) => {
      old.exec(sql);
      old.prepare('INSERT INTO _migrations (version) VALUES (?)').run(i + 1);
    });
    old.prepare(`INSERT INTO projects (id, type, name, meta, status, version_no, created_at, updated_at) VALUES ('p', 'deck', 'L', '{}', 'ready', 0, 1, 1)`).run();
    const ins = old.prepare(`INSERT INTO assets (id, project_id, filename, mime, size, kind, extracted_text, created_at, role) VALUES (?, 'p', ?, ?, 1, ?, ?, ?, 'embed')`);
    ins.run('a2', 'second.png', 'image/png', 'image', null, 30);
    ins.run('c1', 'chart.svg', 'image/svg+xml', 'image', 'make_chart {}', 20);
    ins.run('a1', 'first.pdf', 'application/pdf', 'document', 'text', 10);
    old.close();
    const migrated = openDb(file);
    expect(migrated.prepare('SELECT id, origin, upload_no FROM assets ORDER BY created_at').all()).toEqual([
      { id: 'a1', origin: 'upload', upload_no: 1 },
      { id: 'c1', origin: 'chart', upload_no: null },
      { id: 'a2', origin: 'upload', upload_no: 2 },
    ]);
    migrated.close();
  });

  it('an edit that names uploads by number or name gets those files', async () => {
    const before = mock.calls.length;
    const r = await req('POST', `/api/projects/${deckId}/edit`, { prompt: '把文件 2 放到封面，并参考 notes.txt 的备注', scope: 'global' });
    expect((await waitJob(r.json.job.id)).status).toBe('done');
    const call = mock.calls.slice(before)[0];
    const block = call.text.slice(call.text.indexOf('【修改要求中提到的文件】'));
    expect(block).toMatch(/F2\. 图片「logo\.png」［file_id=F2］，可在页面中通过 <img src="\/api\/assets\//);
    expect(block).toContain('F3. 文件「notes.txt」');
    expect(block).toContain('备注');
    expect(call.images.filter((i) => i.startsWith('data:image/png'))).toHaveLength(1);
    const avail = call.text.slice(call.text.indexOf('【可用素材】')).split('\n\n')[0];
    expect(avail).toContain('「mood.png」');
    expect(avail).not.toContain('「logo.png」');
  });
});

describe('linked roadshows', () => {
  let srcId = '';
  let imageId = '';
  let srcDoc = '';
  let srcVersion = 0;
  let srcAssets = 0;
  let deckId = '';

  beforeAll(async () => {
    const r = await postForm('/api/projects', { type: 'deck', name: '源路演 2024', templateId, content: '去年的数据' }, [
      { filename: 'data.txt', type: 'text/plain', data: Buffer.from('UPLOAD-NEEDLE 2024 年营收 8,888 万元') },
      { filename: 'photo.png', type: 'image/png', data: PNG_1x1 },
      { filename: 'site.html', type: 'text/html', data: Buffer.from(REF_HTML) },
    ]);
    srcId = r.json.project.id;
    expect((await waitJob(r.json.job.id)).status).toBe('done');
    imageId = (db.prepare(`SELECT id FROM assets WHERE project_id = ? AND filename = 'photo.png'`).get(srcId) as { id: string }).id;
    const doc = JSON.parse(row(srcId).doc);
    doc.pages[1].html = doc.pages[1].html.replace(
      '</section>',
      `<p class="kpi">LINK-NEEDLE 营收 8,888 万元</p><img class="src-img" src="/api/assets/${imageId}" alt="照片"></section>`,
    );
    db.prepare('UPDATE projects SET doc = ? WHERE id = ?').run(JSON.stringify(doc), srcId);
    srcDoc = row(srcId).doc;
    srcVersion = row(srcId).version_no;
    srcAssets = (db.prepare('SELECT COUNT(*) AS n FROM assets WHERE project_id = ?').get(srcId) as { n: number }).n;
  });

  it('validates links and keeps their numbers', async () => {
    const r = await req('POST', '/api/projects', { type: 'deck', name: '目标', templateId, content: '新材料' });
    deckId = r.json.project.id;
    expect((await waitJob(r.json.job.id)).status).toBe('done');
    const link = (id: string, ids: unknown) => req('POST', `/api/projects/${id}/links`, { projectIds: ids });
    expect((await link(deckId, [])).status).toBe(400);
    expect((await link(deckId, 'x')).json.error).toBeTruthy();
    expect((await link(deckId, [deckId])).json.error).toMatch(/不能关联路演自身/);
    expect((await link(deckId, ['missing'])).json.error).toMatch(/关联的路演不存在/);
    expect((await link(deckId, Array.from({ length: 9 }, (_, i) => `p${i}`))).json.error).toMatch(/最多关联 8 个路演/);
    expect((await link(templateId, [srcId])).json.error).toMatch(/只有路演材料可以关联其他路演/);
    expect((await link('missing', [srcId])).status).toBe(404);
    const { createProject } = await import('../src/projects.js');
    const empty = createProject(db, 1, { type: 'deck', name: '空的', width: 1920, height: 1080, aspect: '16:9', templateId, folderId: null, brief: {} as any });
    expect((await link(deckId, [empty.id])).json.error).toMatch(/「空的」还没有生成完成，无法关联/);

    const a = await link(deckId, [srcId, templateId]);
    expect(a.status).toBe(200);
    expect(a.json.links.map((l: any) => [l.ref, l.name, l.type, l.pageCount])).toEqual([
      ['R1', '源路演 2024', 'deck', 3],
      ['R2', '蓝色模板', 'template', 3],
    ]);
    expect((await link(deckId, [srcId])).json.links).toHaveLength(2);
    expect((await req('DELETE', `/api/projects/${deckId}/links/${templateId}`)).json.links.map((l: any) => l.ref)).toEqual(['R1']);
    expect((await req('DELETE', `/api/projects/${deckId}/links/${templateId}`)).status).toBe(404);
    // A number is not reused: the next link is R3 even though R2 was removed.
    expect((await link(deckId, [templateId])).json.links.map((l: any) => l.ref)).toEqual(['R1', 'R3']);
    expect((await req('GET', `/api/projects/${deckId}`)).json.links.map((l: any) => [l.ref, l.id])).toEqual([
      ['R1', srcId],
      ['R3', templateId],
    ]);
  });

  it('create validates linkedProjectIds; templates cannot link', async () => {
    const decks = (await req('GET', '/api/projects?type=deck')).json.projects.length;
    expect((await req('POST', '/api/projects', { type: 'template', name: 'T', style: 's', linkedProjectIds: JSON.stringify([srcId]) })).json.error).toMatch(
      /只有路演材料可以关联其他路演/,
    );
    expect((await req('POST', '/api/projects', { type: 'deck', name: 'D', templateId, content: 'c', linkedProjectIds: '[nope' })).json.error).toMatch(/id 无效/);
    expect((await req('POST', '/api/projects', { type: 'deck', name: 'D', templateId, content: 'c', linkedProjectIds: JSON.stringify(['nope']) })).json.error).toMatch(
      /关联的路演不存在/,
    );
    expect((await req('GET', '/api/projects?type=deck')).json.projects.length).toBe(decks);
  });

  it('generation reads every file of a linked roadshow, read-only', async () => {
    const before = mock.calls.length;
    const r = await postForm(
      '/api/projects',
      { type: 'deck', name: '新路演 2025', templateId, content: '沿用去年的数据', notes: 'USE_LINKS', linkedProjectIds: JSON.stringify([srcId, templateId]) },
      [{ filename: 'own.txt', type: 'text/plain', data: Buffer.from('本项目的文件') }],
    );
    expect(r.status).toBe(200);
    const id = r.json.project.id;
    expect((await waitJob(r.json.job.id)).status).toBe('done');
    const calls = mock.calls.slice(before);
    const first = calls[0];
    expect(first.text).toContain('【关联的路演（只读）】');
    expect(first.text).toMatch(/R1「源路演 2024」：路演材料，1920×1080，3 页，1 张页面图片/);
    expect(first.text).toContain('R2「蓝色模板」：模板');
    expect(first.text).toContain('上传的参考文件：R1-F1「data.txt」、R1-F2「photo.png」、R1-F3「site.html」');
    expect(first.text).toContain('F1. 文件「own.txt」［file_id=F1］');
    expect(first.body.tools.map((t: any) => t.function.name)).toEqual(
      expect.arrayContaining(['list_files', 'read_text', 'view_page', 'list_linked_roadshows', 'read_linked_file', 'view_linked_page', 'search_linked_roadshows']),
    );
    const third = calls[2];
    const out = toolResults(third);
    expect(out).toHaveLength(11);
    const all = JSON.parse(out[0]);
    expect(all.map((l: any) => [l.roadshow, l.name, l.type, l.pages, l.images])).toEqual([
      ['R1', '源路演 2024', '路演材料', 3, 1],
      ['R2', '蓝色模板', '模板', 3, 0],
    ]);
    expect(all[0].uploads).toEqual(['R1-F1', 'R1-F2', 'R1-F3']);
    const r1 = JSON.parse(out[1]);
    expect(r1.files.map((f: any) => f.path)).toEqual(expect.arrayContaining(['README.md', 'styles/theme.css']));
    expect(r1.files.filter((f: any) => f.page).map((f: any) => f.page)).toEqual([1, 2, 3]);
    expect(r1.images).toEqual([{ path: `assets/${imageId}.png`, url: `/api/assets/${imageId}`, kind: '上传图片', name: 'photo.png', pages: [2] }]);
    expect(r1.uploads.map((u: any) => [u.file_id, u.name, u.type])).toEqual([
      ['R1-F1', 'data.txt', 'text'],
      ['R1-F2', 'photo.png', 'image'],
      ['R1-F3', 'site.html', 'html'],
    ]);
    expect(out[2]).toMatch(/^R1「源路演 2024」 pages\/[\w.-]+\.html（第 2 页，只读）/);
    expect(out[2]).toContain('class="src-img"');
    expect(out[2]).not.toContain('data-eid');
    expect(out[3]).toContain('MOCK-README-NEED');
    expect(out[4]).toMatch(/找到 \d+ 处「LINK-NEEDLE」/);
    expect(out[4]).toMatch(/R1 pages\/[\w.-]+\.html（第 2 页文字）：.*LINK-NEEDLE 营收 8,888 万元/);
    expect(out[5]).toContain('第 1/3 页');
    expect(out[5]).toMatch(/第 2\/3 页[\s\S]*LINK-NEEDLE 营收 8,888 万元[\s\S]*该页图片：assets\//);
    expect(out[6]).toContain(`地址 /api/assets/${imageId}`);
    expect(out[7]).toContain('UPLOAD-NEEDLE 2024 年营收 8,888 万元');
    expect(out[8]).toContain('R1-F3「site.html」 第 1/2 页');
    expect(out[8]).toContain('HTML-PAGE-ONE');
    expect(out[9]).toMatch(/^错误：没有编号为 R9 的关联路演，可用：R1「源路演 2024」、R2「蓝色模板」/);
    expect(out[10]).toMatch(/^错误：.*write_linked_file/);
    const images = toolImages(third);
    expect(images.filter((u) => u.startsWith('data:image/jpeg'))).toHaveLength(3); // two page screenshots and the HTML upload's page
    expect(images.filter((u) => u.startsWith('data:image/png'))).toHaveLength(1);
    expect(calls.some((c) => c.text.includes('本次只输出 README.md') && c.text.includes('关联的路演'))).toBe(true);
    // Page batches get the same note.
    expect(calls.filter((c) => c.text.includes('【本批任务】')).every((c) => c.text.includes('【关联的路演（只读）】'))).toBe(true);

    expect(row(srcId).doc).toBe(srcDoc);
    expect(row(srcId).version_no).toBe(srcVersion);
    expect((db.prepare('SELECT COUNT(*) AS n FROM assets WHERE project_id = ?').get(srcId) as { n: number }).n).toBe(srcAssets);
    expect((await req('GET', `/api/projects/${id}`)).json.links.map((l: any) => l.ref)).toEqual(['R1', 'R2']);
  });

  let copyId = '';
  let reuseId = '';

  it('images reused from a linked roadshow are copied into the deck when it is saved', async () => {
    const r = await req('POST', '/api/projects', { type: 'deck', name: '复用图片', templateId, content: '复用照片', notes: 'USE_LINK_IMAGE', linkedProjectIds: JSON.stringify([srcId]) });
    reuseId = r.json.project.id;
    expect((await waitJob(r.json.job.id)).status).toBe('done');
    const doc = JSON.parse(row(reuseId).doc);
    const html = doc.pages.map((p: any) => p.html).join('\n');
    const src = html.match(/<img class="linked-img" src="\/api\/assets\/([\w-]+)"/)?.[1];
    expect(src).toBeTruthy();
    expect(src).not.toBe(imageId);
    copyId = src!;
    expect(db.prepare('SELECT project_id, origin, copied_from, role, upload_no FROM assets WHERE id = ?').get(copyId)).toEqual({
      project_id: reuseId,
      origin: 'copy',
      copied_from: imageId,
      role: 'embed',
      upload_no: null,
    });
    const v = db.prepare('SELECT doc FROM project_versions WHERE project_id = ? ORDER BY version_no DESC').get(reuseId) as { doc: string };
    expect(v.doc).toContain(copyId);
    expect(v.doc).not.toContain(imageId);
    const assets = (await req('GET', `/api/projects/${reuseId}`)).json.assets;
    expect(assets).toEqual([expect.objectContaining({ id: copyId, origin: 'copy', fileId: null, filename: 'photo.png' })]);
  });

  it('an edit can link more roadshows; the request picks which ones to use', async () => {
    expect((await req('POST', `/api/projects/${reuseId}/edit`, { prompt: 'x', scope: 'global', linkIds: [reuseId] })).json.error).toMatch(/不能关联路演自身/);
    const before = mock.calls.length;
    const r = await req('POST', `/api/projects/${reuseId}/edit`, { prompt: '按 R2 的版式重排 USE_LINKS', scope: 'global', linkIds: [templateId] });
    expect(r.status).toBe(200);
    expect((await waitJob(r.json.job.id)).status).toBe('done');
    const calls = mock.calls.slice(before);
    expect(calls[0].text).toContain('R2「蓝色模板」（本次修改指定参考）');
    expect(calls[0].text).not.toContain('R1「源路演 2024」（本次修改指定参考）');
    const out = toolResults(calls[2]);
    expect(JSON.parse(out[0]).map((l: any) => l.roadshow)).toEqual(['R1', 'R2']);
    expect(out[2]).toContain('LINK-NEEDLE');
    expect((await req('GET', `/api/projects/${reuseId}`)).json.links.map((l: any) => [l.ref, l.name])).toEqual([
      ['R1', '源路演 2024'],
      ['R2', '蓝色模板'],
    ]);
    const job = (await req('GET', `/api/jobs/${r.json.job.id}`)).json.job;
    expect(job.request.linkIds).toEqual([templateId]);
  });

  it('an edit that puts a linked image on a page copies it too', async () => {
    const r = await req('POST', `/api/projects/${deckId}/edit`, { prompt: '放上去年的照片 USE_LINK_IMAGE', scope: 'global' });
    const job = await waitJob(r.json.job.id);
    expect(job.error).toBeNull();
    const html = JSON.parse(row(deckId).doc).pages.map((p: any) => p.html).join('\n');
    const id = html.match(/<img class="linked-img" src="\/api\/assets\/([\w-]+)"/)?.[1];
    expect(id).toBeTruthy();
    expect(db.prepare('SELECT project_id, copied_from FROM assets WHERE id = ?').get(id)).toEqual({ project_id: deckId, copied_from: imageId });
  });

  it('deleting a linked roadshow removes the link and keeps the copied images', async () => {
    expect((await req('DELETE', `/api/projects/${srcId}`)).status).toBe(200);
    expect(fs.existsSync(path.join(tmp, 'assets', imageId))).toBe(false);
    expect((await req('GET', `/api/projects/${reuseId}`)).json.links.map((l: any) => [l.ref, l.name])).toEqual([['R2', '蓝色模板']]);
    const img = await req('GET', `/api/assets/${copyId}`);
    expect(img.status).toBe(200);
    expect(img.res.rawPayload.equals(PNG_1x1)).toBe(true);
    // The deck still edits, now with only R2 to read.
    const before = mock.calls.length;
    const r = await req('POST', `/api/projects/${reuseId}/edit`, { prompt: '再看看关联 USE_LINKS', scope: 'global' });
    expect((await waitJob(r.json.job.id)).status).toBe('done');
    expect(JSON.parse(toolResults(mock.calls.slice(before)[2])[0]).map((l: any) => l.roadshow)).toEqual(['R2']);
  });
});
