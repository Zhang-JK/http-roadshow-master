import { createRequire } from 'node:module';
import { expect, test, type Browser, type Page } from '@playwright/test';
import fs from 'node:fs';

test.describe.configure({ mode: 'serial' });

let page: Page;
let deckUrl = '';

const PNG_1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

async function makePptx(slides: number): Promise<Buffer> {
  const require = createRequire(new URL('../../server/package.json', import.meta.url));
  const PptxGenJS = require('pptxgenjs');
  const p = new PptxGenJS();
  for (let i = 1; i <= slides; i++) p.addSlide().addText(`参考第 ${i} 页`, { x: 1, y: 1, w: 8, h: 1, fontSize: 32 });
  return (await p.write({ outputType: 'nodebuffer' })) as Buffer;
}

async function login(username: string, password: string) {
  await page.goto('/login');
  await page.fill('input[name=username]', username);
  await page.fill('input[name=password]', password);
  await page.click('button:has-text("登录")');
  await expect(page.locator('[data-testid=user-menu]')).toBeVisible();
}

async function logout() {
  await page.click('[data-testid=user-menu]');
  await page.click('text=退出登录');
  await expect(page.locator('.login-card')).toBeVisible();
}

const stage = () => page.frameLocator('.stage iframe');
const historyItems = () => page.locator('[data-testid=history-item]');

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
});

test('login rejects bad credentials and accepts admin', async () => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/login/);
  await page.fill('input[name=username]', 'admin');
  await page.fill('input[name=password]', 'wrong');
  await page.click('button:has-text("登录")');
  await expect(page.locator('.form-error')).toContainText('用户名或密码错误');
  await login('admin', 'admin123');
  await expect(page.locator('.topnav')).toContainText('模型接入');
});

test('the user menu credits the author and links to the GitHub repository', async () => {
  await page.click('[data-testid=user-menu]');
  await expect(page.locator('[data-testid=author]')).toContainText('Author: Zhang Jiekai');
  const link = page.locator('[data-testid=github-link]');
  await expect(link).toHaveAttribute('href', 'https://github.com/Zhang-JK/http-roadshow-master');
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link.locator('svg')).toBeVisible();
  await page.click('[data-testid=user-menu]');
  await expect(link).toHaveCount(0);
});

test('admin manages model endpoints and runs connectivity tests', async () => {
  await page.click('nav >> text=模型接入');
  const row = page.locator('[data-testid=endpoint-row]').first();
  await expect(row).toContainText('Mock LLM');
  await row.locator('[data-testid=test-endpoint]').click();
  await expect(row.locator('[data-testid=test-status]')).toContainText('多模态识别正确', { timeout: 20_000 });

  const mockUrl = await page.evaluate(() => fetch('/api/llm/endpoints').then((r) => r.json()).then((d) => d.endpoints[0].baseUrl));
  await page.click('[data-testid=add-endpoint]');
  await page.fill('input[name=ep-name]', 'Backup');
  await page.fill('input[name=ep-base]', mockUrl);
  await page.fill('input[name=ep-model]', 'textonly-model');
  await page.fill('input[name=ep-key]', 'good-key');
  await page.click('[data-testid=test-form]');
  await expect(page.locator('[data-testid=form-test-result]')).toContainText('多模态：不支持', { timeout: 20_000 });
  await page.fill('input[name=ep-model]', 'mock-vision-2');
  await page.click('[data-testid=test-form]');
  await expect(page.locator('[data-testid=form-test-result]')).toContainText('测试通过', { timeout: 20_000 });
  await page.click('[data-testid=save-endpoint]');
  await expect(page.locator('[data-testid=endpoint-row]')).toHaveCount(2);
  // A new endpoint goes to the end of the priority order.
  await expect(page.locator('[data-testid=endpoint-row] td:nth-child(2) strong')).toHaveText(['Mock LLM', 'Backup']);
  await expect(page.locator('[data-testid=endpoint-priority]')).toHaveText(['1', '2']);
});

test('admin drags endpoints to set their priority, or moves them with the arrow keys', async () => {
  const rows = page.locator('[data-testid=endpoint-row]');
  const names = rows.locator('td:nth-child(2) strong');
  const savedOrder = () =>
    page.evaluate(() => fetch('/api/llm/endpoints').then((r) => r.json()).then((d) => d.endpoints.map((e: { name: string; priority: number }) => [e.name, e.priority])));
  await expect(page.locator('h3:has-text("用户 → 首选接入点")')).toHaveCount(0);
  await expect(page.locator('.page-head')).toContainText('所有用户使用同一套调度');

  // While Backup is dragged by its handle over the top of Mock LLM, a line marks where it would land; Esc cancels.
  const backupHandle = rows.nth(1).locator('[data-testid=priority-handle]');
  await backupHandle.hover();
  await page.mouse.down();
  const target = (await rows.nth(0).boundingBox())!;
  await page.mouse.move(target.x + 300, target.y + 8);
  await page.mouse.move(target.x + 300, target.y + 6);
  await expect(rows.nth(0)).toHaveClass(/drop-before/);
  await expect(rows.nth(1)).toHaveClass(/dragging/);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(rows.nth(0)).not.toHaveClass(/drop-before/);
  await expect(rows.nth(1)).not.toHaveClass(/dragging/);
  await expect(names).toHaveText(['Mock LLM', 'Backup']);

  await backupHandle.dragTo(rows.nth(0), { targetPosition: { x: 300, y: 6 } });
  await expect(names).toHaveText(['Backup', 'Mock LLM']);
  await expect(page.locator('[data-testid=endpoint-priority]')).toHaveText(['1', '2']);
  await expect(page.locator('.toast-success', { hasText: '优先级已更新' })).toBeVisible();
  await expect(rows.nth(0)).not.toHaveClass(/drop-before|dragging/);
  expect(await savedOrder()).toEqual([['Backup', 1], ['Mock LLM', 2]]);
  await page.reload();
  await expect(names).toHaveText(['Backup', 'Mock LLM']);

  // Dropping a row where it already is changes nothing.
  await rows.nth(0).locator('[data-testid=priority-handle]').dragTo(rows.nth(1), { targetPosition: { x: 300, y: 4 } });
  await expect(names).toHaveText(['Backup', 'Mock LLM']);

  // From the keyboard: focus Mock LLM's handle and press ↑; the focus stays on it.
  await rows.nth(1).locator('[data-testid=priority-handle]').focus();
  await page.keyboard.press('ArrowUp');
  await expect(names).toHaveText(['Mock LLM', 'Backup']);
  await expect(rows.nth(0).locator('[data-testid=priority-handle]')).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(names).toHaveText(['Mock LLM', 'Backup']);
  await expect.poll(savedOrder).toEqual([['Mock LLM', 1], ['Backup', 2]]);
});

test('generation settings default to staged multi-file output within a 200K context', async () => {
  await expect(page.locator('[data-testid=generate-mode]')).toHaveValue('files');
  await expect(page.locator('[data-testid=pages-per-call]')).toHaveValue('3');
  await expect(page.locator('[data-testid=gen-parallel]')).toHaveValue('4');
  await expect(page.locator('[data-testid=max-tokens]')).toHaveValue('65536');
  await expect(page.locator('[data-testid=context-tokens]')).toHaveValue('200000');
  await page.selectOption('[data-testid=generate-mode]', 'single');
  await expect(page.locator('[data-testid=pages-per-call]')).toHaveCount(0);
  // Whole-deck edits run their page groups in parallel too, so the limit stays.
  await expect(page.locator('[data-testid=gen-parallel]')).toHaveValue('4');
  await page.selectOption('[data-testid=generate-mode]', 'files');
  await expect(page.locator('[data-testid=pages-per-call]')).toBeVisible();
  const s = await page.evaluate(() => fetch('/api/settings').then((r) => r.json()));
  expect(s.settings.generateMode).toBe('files');
});

test('system update page shows version and explains dev-mode instances cannot self-update', async () => {
  await page.click('nav >> text=系统更新');
  await expect(page.locator('[data-testid=current-version]')).toContainText(/\d+\.\d+\.\d+/);
  await expect(page.locator('.notice')).toContainText('deploy.sh install');
  await expect(page.locator('[data-testid=check-update]')).toHaveCount(0);
});

test('admin creates another user', async () => {
  await page.click('nav >> text=用户管理');
  await page.click('[data-testid=add-user]');
  await page.fill('input[name=new-username]', 'carol');
  await page.fill('input[name=new-display]', '卡罗尔');
  await page.fill('input[name=new-password]', 'carol123');
  await page.click('[data-testid=save-user]');
  await expect(page.locator('[data-testid=user-row]')).toHaveCount(3);
  await expect(page.locator('[data-testid=user-row]').nth(1)).toContainText('MCP 服务账户');
  await expect(page.locator('[data-testid=user-row]').nth(2)).toContainText('卡罗尔');
});

test('create a template through the dialog and watch it generate', async () => {
  await page.click('nav >> text=模板');
  await page.click('[data-testid=create-btn]');
  await page.fill('input[name=name]', 'E2E 模板');
  await page.click('.chip:has-text("科技深色")');
  await expect(page.locator('textarea[name=style]')).toHaveValue('科技深色');
  await page.click('.chip:has-text("融资路演")');
  await page.locator('[data-testid=file-input]').setInputFiles({
    name: 'logo.png',
    mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'),
  });
  await expect(page.locator('.file-list li')).toHaveCount(1);
  await page.click('[data-testid=submit-create]');
  await expect(page).toHaveURL(/\/p\//);
  await expect(page.locator('.gen-state')).toContainText('AI 正在生成');
  await expect(page.locator('[data-testid=page-thumb]')).toHaveCount(3, { timeout: 30_000 });
  await expect(page.locator('[data-testid=page-indicator]')).toHaveText('第 1 / 3 页');
  await expect(page.locator('.toast-success')).toContainText('交付检查通过');
  await expect(historyItems()).toHaveCount(1);
  await expect(historyItems().first()).toContainText('生成');
});

test('page navigation by buttons, keyboard and thumbnails', async () => {
  await page.click('button:has-text("下一页")');
  await expect(page.locator('[data-testid=page-indicator]')).toHaveText('第 2 / 3 页');
  await expect(stage().locator('h1')).toHaveText('第2页标题');
  await page.locator('body').press('ArrowRight');
  await expect(page.locator('[data-testid=page-indicator]')).toHaveText('第 3 / 3 页');
  await page.locator('[data-testid=page-thumb]').nth(1).click();
  await expect(page.locator('[data-testid=page-indicator]')).toHaveText('第 2 / 3 页');
});

test('click-select an element and edit it; the prompt carries page + element', async () => {
  await stage().locator('h1').click();
  await expect(page.locator('[data-testid=scope-chip]')).toHaveText('第 2 页 · 1 个元素');
  await expect(page.locator('.sel-chip')).toContainText('标题');
  await page.fill('[data-testid=prompt-input]', '把标题改为 MARK');
  await page.click('[data-testid=send-btn]');
  await expect(page.locator('.job-item')).toContainText('第 2 页 · 1 个元素');
  await expect(historyItems()).toHaveCount(2, { timeout: 30_000 });
  await expect(stage().locator('h1')).toContainText('已修改：MARK');
  const top = historyItems().first();
  await expect(top).toContainText('管理员');
  await expect(top).toContainText('第 2 页 · 1 个选中元素');
  await expect(top).toContainText('修改 1 个元素');
  await top.locator('button:has-text("详情")').click();
  await expect(top.locator('.el-group')).toContainText('<h1>');
});

test('shift-click multi-select, select parent, and marquee selection', async () => {
  await stage().locator('body').press('Escape');
  await expect(page.locator('[data-testid=scope-seg]')).toBeVisible();
  await stage().locator('li').first().click();
  await stage().locator('li').nth(1).click({ modifiers: ['Shift'] });
  await expect(page.locator('[data-testid=scope-chip]')).toHaveText('第 2 页 · 2 个元素');
  await page.click('button:has-text("选择上级")');
  await expect(page.locator('[data-testid=scope-chip]')).toHaveText('第 2 页 · 1 个元素');
  await expect(page.locator('.sel-chip')).toContainText('列表');
  await page.click('button:has-text("取消选择")');
  await expect(page.locator('[data-testid=scope-seg]')).toBeVisible();

  // Drag a marquee around the paragraph and the list (in screen coordinates of the scaled iframe).
  const frameBox = (await page.locator('.stage iframe').boundingBox())!;
  const scale = frameBox.width / 1920;
  const rects = await stage().locator('section.slide').evaluate((s) => {
    const r = (sel: string) => s.querySelector(sel)!.getBoundingClientRect();
    const p = r('p'), u = r('ul');
    const w = s.getBoundingClientRect().width;
    return { x1: Math.max(2, Math.min(p.left, u.left) - 10), y1: p.top - 10, x2: Math.min(w - 2, Math.max(p.right, u.right) + 10), y2: u.bottom + 10 };
  });
  await page.mouse.move(frameBox.x + rects.x1 * scale, frameBox.y + rects.y1 * scale);
  await page.mouse.down();
  await page.mouse.move(frameBox.x + ((rects.x1 + rects.x2) / 2) * scale, frameBox.y + ((rects.y1 + rects.y2) / 2) * scale, { steps: 5 });
  await page.mouse.move(frameBox.x + rects.x2 * scale, frameBox.y + rects.y2 * scale, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator('[data-testid=scope-chip]')).toHaveText('第 2 页 · 2 个元素');
  await expect(page.locator('.sel-chip').nth(0)).toContainText('段落');
  await expect(page.locator('.sel-chip').nth(1)).toContainText('列表');
  await page.click('button:has-text("取消选择")');
});

test('page-scope and whole-document edits', async () => {
  await page.click('[data-testid=scope-seg] button:has-text("仅第 2 页")');
  await page.fill('[data-testid=prompt-input]', '这一页加一段话');
  await page.keyboard.press('Control+Enter');
  await expect(historyItems()).toHaveCount(3, { timeout: 30_000 });
  await expect(historyItems().first()).toContainText('单页');
  await expect(stage().locator('section')).toContainText('整页新增段落');

  await page.click('[data-testid=scope-seg] button:has-text("整份材料")');
  await page.fill('[data-testid=prompt-input]', '整体换一个主色');
  await page.click('[data-testid=send-btn]');
  await expect(historyItems()).toHaveCount(4, { timeout: 30_000 });
  await expect(historyItems().first()).toContainText('整份材料');
  await expect(historyItems().first()).toContainText('样式变更');
});

test('page duplicate and delete', async () => {
  const thumb = page.locator('[data-testid=page-thumb]').first();
  await thumb.hover();
  await thumb.locator('button[title="复制此页"]').click();
  await expect(page.locator('[data-testid=page-thumb]')).toHaveCount(4);
  page.once('dialog', (d) => d.accept());
  const second = page.locator('[data-testid=page-thumb]').nth(1);
  await second.hover();
  await second.locator('[data-testid=page-delete]').click();
  await expect(page.locator('[data-testid=page-thumb]')).toHaveCount(3);
  await expect(historyItems().first()).toContainText('删除页面');
});

test('drag a page thumbnail to change the order; Alt + arrow keys move the focused page', async () => {
  const thumbs = page.locator('[data-testid=page-thumb]');
  const titles = () => thumbs.evaluateAll((els) => els.map((el) => el.querySelector('iframe')!.contentDocument!.querySelector('h1, h2')?.textContent ?? ''));
  await expect(thumbs.first().locator('button[title="上移"], button[title="下移"]')).toHaveCount(0);
  const [a, b, c] = await titles();

  // While dragging, a line shows where the page would land.
  const last = (await thumbs.nth(2).boundingBox())!;
  await thumbs.nth(0).hover();
  await page.mouse.down();
  await page.mouse.move(last.x + last.width / 2, last.y + last.height - 6, { steps: 5 });
  await page.mouse.move(last.x + last.width / 2, last.y + last.height - 4);
  await expect(thumbs.nth(2)).toHaveClass(/drop-after/);
  await expect(thumbs.nth(0)).toHaveClass(/dragging/);
  await page.mouse.up();
  await expect.poll(titles).toEqual([b, c, a]);
  await expect(historyItems().first()).toContainText('将第 1 页移动到第 3 位');
  await expect(thumbs.nth(2)).not.toHaveClass(/drop-after|dragging/);

  // Dropping a page where it already is changes nothing.
  const versions = await historyItems().count();
  await thumbs.nth(1).dragTo(thumbs.nth(1), { targetPosition: { x: 40, y: 10 } });
  await expect.poll(titles).toEqual([b, c, a]);
  expect(await historyItems().count()).toBe(versions);

  await thumbs.nth(2).focus();
  await page.keyboard.press('Alt+ArrowUp');
  await expect.poll(titles).toEqual([b, a, c]);
  await expect(thumbs.nth(1)).toBeFocused();
  await page.keyboard.press('Alt+ArrowUp');
  await expect.poll(titles).toEqual([a, b, c]);
  await expect(historyItems().first()).toContainText('将第 2 页移动到第 1 位');
});

test('preview and revert a historical version', async () => {
  const v1 = historyItems().last();
  await v1.locator('button:has-text("预览")').click();
  await expect(page.locator('.preview-banner')).toContainText('v1');
  await page.locator('[data-testid=page-thumb]').nth(1).click();
  await expect(stage().locator('h1')).toHaveText('第2页标题');
  page.once('dialog', (d) => d.accept());
  await page.click('.preview-banner button:has-text("恢复此版本")');
  await expect(page.locator('.preview-banner')).toHaveCount(0);
  await expect(historyItems().first()).toContainText('恢复版本');
  await expect(historyItems().first()).toContainText('恢复到版本 v1');
});

test('double-click a text-only element to edit it in place, without the AI; each save is a version in history', async () => {
  await expect(page.locator('[data-testid=page-indicator]')).toHaveText('第 2 / 3 页');
  const count = await historyItems().count();
  const editBar = page.locator('[data-testid=text-edit-bar]');
  const body = stage().locator('p.body').first();
  const title = stage().locator('h1');
  await expect(body).toHaveText('第2页正文内容');

  await body.hover();
  await expect(stage().locator('[data-rs-ui] > div', { hasText: '段落 <p> · 双击改字' })).toBeVisible();

  // Enter saves; Shift+Enter is a line break.
  await body.dblclick();
  await expect(editBar).toBeVisible();
  await expect(body).toHaveAttribute('contenteditable', /plaintext-only|true/);
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('直接改的正文 <b>A&B</b>');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('第二行');
  await page.keyboard.press('Enter');
  await expect(editBar).toHaveCount(0);
  await expect(page.locator('.toast-success', { hasText: `文字已保存（v` })).toBeVisible();
  await expect(historyItems()).toHaveCount(count + 1);
  const top = historyItems().first();
  await expect(top).toContainText('直接改字');
  await expect(top).toContainText('管理员');
  await expect(top).toContainText('第 2 页 · 1 个选中元素');
  await expect(top.locator('[data-testid=hist-text] del')).toHaveText('第2页正文内容');
  expect(await top.locator('[data-testid=hist-text] ins').textContent()).toBe('直接改的正文 <b>A&B</b>\n第二行');
  await expect(top.locator('[data-testid=hist-cost]')).toHaveCount(0);
  await expect(body).not.toHaveAttribute('contenteditable');
  expect(await body.evaluate((el) => el.getAttribute('style'))).toBeNull();
  const projectId = new URL(page.url()).pathname.split('/').pop();
  const saved = async () => (await (await page.request.get(`/api/projects/${projectId}`)).json()).project.doc;
  expect((await saved()).pages[1].html).toMatch(/>直接改的正文 &lt;b&gt;A&amp;B&lt;\/b&gt;<br>第二行<\/p>/);

  // Esc, the bar's cancel button, and emptying the text all leave it as it was.
  await body.dblclick();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('SHOULD-NOT-SAVE');
  await page.keyboard.press('Escape');
  await expect(editBar).toHaveCount(0);
  await expect(body).toHaveText('直接改的正文 <b>A&B</b>第二行');
  await title.dblclick();
  await page.keyboard.type('XX');
  await page.click('[data-testid=text-edit-cancel]');
  await expect(editBar).toHaveCount(0);
  await expect(title).toHaveText('第2页标题');
  await body.dblclick();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Enter');
  await expect(page.locator('.toast-info', { hasText: '文字不能为空' })).toBeVisible();
  await expect(body).toHaveText('直接改的正文 <b>A&B</b>第二行');
  await expect(historyItems()).toHaveCount(count + 1);

  // The 直接改字 button on a selected element, then the bar's save button.
  await title.click();
  await expect(page.locator('[data-testid=scope-chip]')).toHaveText('第 2 页 · 1 个元素');
  await page.click('[data-testid=edit-text-btn]');
  await expect(editBar).toBeVisible();
  await page.keyboard.type(' · 按钮');
  await page.click('[data-testid=text-edit-save]');
  await expect(historyItems()).toHaveCount(count + 2);
  await expect(title).toHaveText('第2页标题 · 按钮');
  await expect(historyItems().first().locator('[data-testid=hist-text] ins')).toHaveText('第2页标题 · 按钮');

  // Clicking somewhere else saves too; a list holds more than text, so it is left to the AI.
  const li = stage().locator('li').first();
  await li.dblclick();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('新要点');
  await title.click();
  await expect(historyItems()).toHaveCount(count + 3);
  await expect(li).toHaveText('新要点');
  await expect(page.locator('[data-testid=edit-text-btn]')).toBeVisible();
  await stage().locator('ul').dispatchEvent('dblclick');
  await expect(page.locator('.toast-info', { hasText: '没有可以直接修改的文字' })).toBeVisible();
  await expect(editBar).toHaveCount(0);
  await expect(page.locator('.sel-chip')).toContainText('列表');
  await expect(page.locator('[data-testid=edit-text-btn]')).toHaveCount(0);
  await page.click('button:has-text("取消选择")');

  // Someone else changed the same text meanwhile: nothing is overwritten and the stage shows their text.
  await body.dblclick();
  await page.keyboard.type(' 我的');
  const pageId = (await saved()).pages[1].id;
  const eid = await body.getAttribute('data-eid');
  const other = await page.request.put(`/api/projects/${projectId}/pages/${pageId}/elements/${eid}/text`, { data: { text: '别人改的正文' } });
  expect(other.ok()).toBe(true);
  await page.keyboard.press('Enter');
  await expect(page.locator('.toast-error', { hasText: '文字没有保存' })).toContainText('别人改的正文');
  await expect(body).toHaveText('别人改的正文');
  await expect(historyItems()).toHaveCount(count + 4);
});

test('double-click any text, even beside icons or styled words, to edit just that text in place', async () => {
  const back = page.url();
  const created = await (await page.request.post('/api/projects', { data: { type: 'template', style: '简约', name: '混排文字', notes: 'MIXED_TEXT' } })).json();
  const job = async () => (await (await page.request.get(`/api/jobs/${created.job.id}`)).json()).job.status;
  await expect.poll(job, { timeout: 60_000 }).toBe('done');
  const pid = created.project.id;
  await page.goto(`/p/${pid}`);
  await page.locator('[data-testid=page-thumb]').nth(1).click();
  const count = await historyItems().count();
  const editBar = page.locator('[data-testid=text-edit-bar]');
  const note = stage().locator('p.note');
  const tag = stage().locator('div.tag');
  const editingRun = stage().locator('rs-text');
  await expect(note).toHaveText('收入 3,200 万元，同比 +180%');
  const saved = async () => (await (await page.request.get(`/api/projects/${pid}`)).json()).project.doc.pages[1].html as string;
  // Where a piece of an element's own text is drawn, in page coordinates (the stage is scaled).
  const at = async (el: typeof note, text: string) => {
    const r = await el.evaluate((e, t) => {
      for (const n of Array.from(e.childNodes)) {
        if (n.nodeType !== 3 || !(n as Text).data.includes(t)) continue;
        const rg = document.createRange();
        rg.selectNodeContents(n);
        const b = rg.getBoundingClientRect();
        return { x: b.left + b.width / 2, y: b.top + b.height / 2, w: innerWidth };
      }
      return null;
    }, text);
    const box = (await page.locator('.stage iframe').boundingBox())!;
    return { x: box.x + (r!.x * box.width) / r!.w, y: box.y + (r!.y * box.width) / r!.w };
  };
  const dblclickText = async (el: typeof note, text: string) => {
    const { x, y } = await at(el, text);
    await page.mouse.dblclick(x, y);
  };

  await note.hover();
  await expect(stage().locator('[data-rs-ui] > div', { hasText: '段落 <p> · 双击其中文字可直接改' })).toBeVisible();

  // Only the run under the pointer becomes editable; the bold number and italic growth stay as they are.
  await dblclickText(note, '万元');
  await expect(editBar).toBeVisible();
  await expect(editingRun).toHaveText('万元，同比');
  await expect(editingRun).toHaveAttribute('contenteditable', /plaintext-only|true/);
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('亿元，环比');
  await page.keyboard.press('Enter');
  await expect(editBar).toHaveCount(0);
  await expect(page.locator('.toast-success', { hasText: '文字已保存（v' })).toBeVisible();
  await expect(historyItems()).toHaveCount(count + 1);
  const top = historyItems().first();
  await expect(top).toContainText('直接改字');
  await expect(top.locator('[data-testid=hist-text] del')).toHaveText('万元，同比');
  await expect(top.locator('[data-testid=hist-text] ins')).toHaveText('亿元，环比');
  await expect(editingRun).toHaveCount(0);
  await expect(note).toHaveText('收入 3,200 亿元，环比 +180%');
  expect(await saved()).toMatch(/<p class="note" data-eid="[^"]+">收入 <b class="num" data-eid="[^"]+">3,200<\/b> 亿元，环比 <i data-eid="[^"]+">\+180%<\/i><\/p>/);

  // Esc puts the run back exactly as it was.
  await dblclickText(note, '收入');
  await expect(editingRun).toHaveText('收入');
  await page.keyboard.type('XX');
  await page.keyboard.press('Escape');
  await expect(editBar).toHaveCount(0);
  await expect(editingRun).toHaveCount(0);
  await expect(note).toHaveText('收入 3,200 亿元，环比 +180%');
  await expect(note.locator('b.num')).toHaveText('3,200');

  // The text beside an icon; clicking elsewhere saves, and its line break and small print stay.
  await dblclickText(tag, '重点客户');
  await expect(editingRun).toHaveText('重点客户');
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('核心客户');
  await stage().locator('h1').click();
  await expect(historyItems()).toHaveCount(count + 2);
  await expect(tag).toHaveText('核心客户12 家');
  expect(await saved()).toMatch(/<span class="dot" data-eid="[^"]+"><\/span>核心客户<br><small data-eid="[^"]+">12 家<\/small><\/div>/);

  // The 直接改字 button works when the element has a single run of text, which needs no pointer.
  await tag.click({ position: { x: 5, y: 5 } });
  await expect(page.locator('.sel-chip')).toContainText('区块');
  await page.click('[data-testid=edit-text-btn]');
  await expect(editingRun).toHaveText('核心客户');
  await page.keyboard.type(' · 按钮');
  await page.click('[data-testid=text-edit-save]');
  await expect(historyItems()).toHaveCount(count + 3);
  await expect(tag).toHaveText('核心客户 · 按钮12 家');
  await note.click({ position: { x: 2, y: 2 } });
  await expect(page.locator('.sel-chip')).toContainText('段落');
  await expect(page.locator('[data-testid=edit-text-btn]')).toHaveCount(0);

  // Away from any text there is nothing to type over.
  await note.dispatchEvent('dblclick', { clientX: 1, clientY: 1 });
  await expect(page.locator('.toast-info', { hasText: '没有可以直接修改的文字' })).toBeVisible();
  await expect(editBar).toHaveCount(0);
  await expect(historyItems()).toHaveCount(count + 3);

  // A label in an SVG chart is typed over in a box laid over it; a line break cannot go there.
  const label = stage().locator('svg.mini text').nth(1);
  const overlay = stage().locator('[data-rs-ui] [contenteditable]');
  await label.hover();
  await expect(stage().locator('[data-rs-ui] > div', { hasText: '图表/图形 <svg> · 双击其中文字可直接改' })).toBeVisible();
  await dblclickText(label, '3,200');
  await expect(editBar).toBeVisible();
  await expect(overlay).toHaveText('3,200');
  await page.keyboard.type('XX');
  await page.keyboard.press('Escape');
  await expect(overlay).toHaveCount(0);
  await expect(label).toHaveText('3,200');
  await dblclickText(label, '3,200');
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('4,500');
  await page.keyboard.press('Shift+Enter');
  await expect(overlay).toHaveCount(0);
  await expect(historyItems()).toHaveCount(count + 4);
  await expect(historyItems().first().locator('[data-testid=hist-text] ins')).toHaveText('4,500');
  await expect(label).toHaveText('4,500');
  await expect(stage().locator('svg.mini text').first()).toHaveText('营收');
  expect(await saved()).toContain('text-anchor="middle">4,500</text>');

  // Where generated labels overlap, the one drawn on top is edited; text under a transparent layer
  // laid over it can still be double-clicked.
  await dblclickText(stage().locator('svg.mini text').nth(3), '顶层');
  await expect(overlay).toHaveText('顶层');
  await page.keyboard.press('Escape');
  const veiled = stage().locator('.legend span');
  await dblclickText(veiled, '图例说明');
  await expect(veiled).toHaveAttribute('contenteditable', /plaintext-only|true/);
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('新图例');
  await page.keyboard.press('Enter');
  await expect(historyItems()).toHaveCount(count + 5);
  await expect(veiled).toHaveText('新图例');
  expect(await veiled.getAttribute('style')).toBeNull();

  await page.request.delete(`/api/projects/${pid}`);
  await page.goto(back);
  await page.locator('[data-testid=page-thumb]').nth(1).click();
  await expect(page.locator('[data-testid=page-indicator]')).toHaveText('第 2 / 3 页');
});

test('present the deck full screen from the editor, starting at the current page', async () => {
  const indicator = page.locator('[data-testid=page-indicator]');
  const show = page.locator('[data-testid=slideshow]');
  const count = page.locator('[data-testid=slideshow-count]');
  const title = () => page.frameLocator('.slideshow-slide.on iframe').locator('h1');
  await expect(indicator).toHaveText('第 2 / 3 页');

  // Keys and clicks move through the pages; every page is rendered read-only, one shown at a time.
  await page.click('[data-testid=present-btn]');
  await expect(show).toBeVisible();
  await expect(count).toHaveText('2 / 3');
  await expect(show.locator('.slideshow-slide')).toHaveCount(3);
  await expect(show.locator('.slideshow-slide.on')).toHaveCount(1);
  await expect(title()).toContainText('第2页标题');
  await expect(page.frameLocator('.slideshow-slide.on iframe').locator('[data-rs-ui]')).toHaveCount(0);
  await page.keyboard.press('ArrowRight');
  await expect(count).toHaveText('3 / 3');
  await expect(title()).toHaveText('第3页标题');
  await page.keyboard.press('ArrowLeft');
  await expect(count).toHaveText('2 / 3');
  await show.click({ position: { x: 1200, y: 500 } });
  await expect(count).toHaveText('3 / 3');
  // Past the last page the show ends, and the editor is left on the page it ended on.
  await page.keyboard.press('Space');
  await expect(show).toHaveCount(0);
  await expect(indicator).toHaveText('第 3 / 3 页');

  // Home, the left edge to go back, Esc to leave; the editor's own keys do not act behind the show.
  await page.click('[data-testid=present-btn]');
  await expect(count).toHaveText('3 / 3');
  await page.keyboard.press('Home');
  await expect(count).toHaveText('1 / 3');
  await show.click({ position: { x: 1200, y: 500 } });
  await expect(count).toHaveText('2 / 3');
  await show.click({ position: { x: 40, y: 500 } });
  await expect(count).toHaveText('1 / 3');
  await expect(indicator).toHaveText('第 3 / 3 页');
  await page.keyboard.press('Escape');
  await expect(show).toHaveCount(0);
  await expect(indicator).toHaveText('第 1 / 3 页');

  // The exit button.
  await page.locator('[data-testid=page-thumb]').nth(1).click();
  await page.click('[data-testid=present-btn]');
  await expect(count).toHaveText('2 / 3');
  await page.mouse.move(700, 400);
  await page.click('[data-testid=slideshow-exit]');
  await expect(show).toHaveCount(0);
  await expect(indicator).toHaveText('第 2 / 3 页');
  await page.keyboard.press('ArrowRight');
  await expect(indicator).toHaveText('第 3 / 3 页');
  await page.locator('[data-testid=page-thumb]').nth(1).click();
  await expect(indicator).toHaveText('第 2 / 3 页');
});

test('export HTML, PDF and PPTX downloads', async () => {
  for (const [label, ext, magic] of [
    ['下载 HTML', 'html', '<!DOCTYPE'],
    ['导出 PDF（矢量', 'pdf', '%PDF'],
    ['导出 PDF（图片', 'pdf', '%PDF'],
    ['导出 PPT', 'pptx', 'PK'],
    ['下载源文件', 'zip', 'PK'],
  ] as const) {
    await page.click('[data-testid=export-btn]');
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 60_000 }), page.click(`.dropdown button:has-text("${label}")`)]);
    expect(dl.suggestedFilename()).toBe(`E2E 模板.${ext}`);
    const file = await dl.path();
    const head = fs.readFileSync(file).subarray(0, 16).toString('latin1');
    expect(head.startsWith(magic)).toBe(true);
  }
});

test('files tab shows README, styles and pages; README edits become a version', async () => {
  await page.click('[data-testid=tab-files]');
  const items = page.locator('[data-testid=file-item]');
  await expect(items).toHaveCount(6);
  await expect(items.nth(0)).toContainText('README.md');
  await expect(items.nth(1)).toContainText('styles/theme.css');
  await expect(items.nth(3)).toContainText('pages/cover.html');
  await expect(page.locator('[data-testid=file-content]')).toContainText('MOCK-README-NEED');
  await expect(page.locator('[data-testid=file-content]')).toContainText('## 页面规划');

  await items.nth(4).click();
  await expect(page.locator('[data-testid=file-content]')).toContainText('第2页标题');
  await page.locator('[data-testid=page-thumb]').first().click();
  await page.click('button:has-text("定位到此页")');
  await expect(page.locator('[data-testid=page-indicator]')).toHaveText('第 2 / 3 页');

  await items.nth(0).click();
  await page.click('[data-testid=readme-edit]');
  await page.fill('[data-testid=readme-text]', '# E2E 模板\n\n## 风格约定\n- 主色：墨绿 E2E-README');
  await page.click('[data-testid=readme-save]');
  await expect(page.locator('[data-testid=file-content]')).toContainText('E2E-README', { timeout: 10_000 });
  await page.click('.tabs button:has-text("修改历史")');
  await expect(historyItems().first()).toContainText('编辑 README');
  await expect(historyItems().first()).toContainText('README 更新');
});

test('rename project from the editor title', async () => {
  await page.click('.editor-title');
  await page.fill('.name-input', 'E2E 模板 · 改名');
  await page.keyboard.press('Enter');
  await expect(page.locator('.editor-title')).toHaveText('E2E 模板 · 改名');
});

test('create a deck: choose template, describe content, attach materials', async () => {
  await page.goto('/decks');
  await page.click('[data-testid=create-btn]');
  await expect(page.locator('.modal-head')).toContainText('选择模板');
  await expect(page.locator('[data-testid=next-step]')).toBeDisabled();
  await page.locator('[data-testid=template-option]').first().click();
  await page.click('[data-testid=next-step]');
  await page.fill('input[name=name]', 'E2E 路演');
  await expect(page.locator('[data-testid=submit-create]')).toBeDisabled();
  await page.fill('textarea[name=content]', '公司简介、产品、市场、团队、融资计划');
  await page.locator('[data-testid=file-input]').setInputFiles([
    { name: 'facts.txt', mimeType: 'text/plain', buffer: Buffer.from('ARR 1200 万') },
    { name: 'old-deck.pptx', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', buffer: await makePptx(3) },
    { name: 'mood.png', mimeType: 'image/png', buffer: PNG_1x1 },
  ]);
  const list = page.locator('[data-testid=ref-file-list]');
  await expect(list).toContainText('逐页转图片参考');
  await list.locator('li:has-text("mood.png") button:has-text("仅参考")').click();
  await expect(list.locator('li:has-text("mood.png") button.on')).toHaveText('仅参考');
  await page.click('[data-testid=submit-create]');
  await expect(page.locator('[data-testid=page-thumb]')).toHaveCount(3, { timeout: 30_000 });
  await expect(page.locator('.editor-top')).toContainText('模板：E2E 模板 · 改名');
  await page.click('.tabs button:has-text("素材")');
  await expect(page.locator('.asset-list')).toContainText('facts.txt');
  await expect(page.locator('.asset-list li:has-text("old-deck.pptx")')).toContainText('3 页图片');
  await expect(page.locator('.asset-list li:has-text("mood.png")')).toContainText('仅参考');
  deckUrl = page.url();
});

test('a second user edits the same deck and history attributes the change', async () => {
  const url = page.url();
  await page.goto('/decks');
  await logout();
  await login('carol', 'carol123');
  await expect(page.locator('.topnav')).not.toContainText('模型接入');
  await expect(page.locator('.topnav')).not.toContainText('系统更新');
  await page.click('nav >> text=用户管理');
  await expect(page.locator('[data-testid=add-user]')).toHaveCount(0);
  await page.goto(url);
  await stage().locator('p').first().click();
  await page.fill('[data-testid=prompt-input]', 'MARK 段落');
  await page.click('[data-testid=send-btn]');
  await expect(historyItems()).toHaveCount(2, { timeout: 30_000 });
  await expect(historyItems().first()).toContainText('卡罗尔');
  await expect(historyItems().first()).toContainText('第 1 页 · 1 个选中元素');
  await expect(historyItems().last()).toContainText('管理员');
  await page.goto('/models');
  await expect(page).toHaveURL(/\/templates/);
});

test('attach a PPT to an edit from the prompt bar', async () => {
  await page.goto('/decks');
  await logout();
  await login('admin', 'admin123');
  await page.goto(deckUrl);
  await page.locator('[data-testid=attach-input]').setInputFiles({
    name: 'competitor.pptx',
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    buffer: await makePptx(2),
  });
  await expect(page.locator('.composer [data-testid=ref-file-list]')).toContainText('competitor.pptx');
  await page.click('[data-testid=scope-seg] button:has-text("整份材料")');
  await page.fill('[data-testid=prompt-input]', '参考附件调整');
  await page.click('[data-testid=send-btn]');
  await expect(page.locator('.composer [data-testid=ref-file-list]')).toHaveCount(0);
  await expect(historyItems()).toHaveCount(3, { timeout: 30_000 });
  await page.click('.tabs button:has-text("素材")');
  await expect(page.locator('.asset-list li:has-text("competitor.pptx")')).toContainText('2 页图片');
});

test('attach an HTML deck as a page-by-page reference', async () => {
  await page.goto(deckUrl);
  const html = `<html><head><style>.slide{width:1280px;height:720px}</style></head><body>${[1, 2, 3]
    .map((i) => `<section class="slide"><h1>网页参考 ${i}</h1></section>`)
    .join('')}</body></html>`;
  await page.locator('[data-testid=attach-input]').setInputFiles({ name: 'old-site.html', mimeType: 'text/html', buffer: Buffer.from(html) });
  await expect(page.locator('.composer [data-testid=ref-file-list] li:has-text("old-site.html")')).toContainText('逐页转图片参考');
  await page.click('[data-testid=scope-seg] button:has-text("整份材料")');
  await page.fill('[data-testid=prompt-input]', '参考网页调整');
  await page.click('[data-testid=send-btn]');
  await expect(historyItems()).toHaveCount(4, { timeout: 30_000 });
  await expect(page.locator('.toast-success')).toContainText('修改已应用（自检：未修改；交付检查通过）');
  await page.click('.tabs button:has-text("素材")');
  await expect(page.locator('.asset-list li:has-text("old-site.html")')).toContainText('3 页图片');
});

test('link other roadshows as read-only references when creating a deck and with an edit; uploads show their file numbers', async () => {
  const sourceId = deckUrl.split('/p/')[1];
  const sourceBefore = (await (await page.request.get(`/api/projects/${sourceId}`)).json()).project.versionNo;
  await page.goto('/decks');
  await page.click('[data-testid=create-btn]');
  await page.locator('[data-testid=template-option]').first().click();
  await page.click('[data-testid=next-step]');
  await page.fill('input[name=name]', 'E2E 引用路演');
  await page.fill('textarea[name=content]', '沿用 R1 的市场数据，并把文件 2 放到封面 USE_LINKS');
  await page.locator('[data-testid=file-input]').setInputFiles([
    { name: 'brief.txt', mimeType: 'text/plain', buffer: Buffer.from('新一年的目标') },
    { name: 'cover.png', mimeType: 'image/png', buffer: PNG_1x1 },
  ]);
  const files = page.locator('[data-testid=ref-file-list]');
  await expect(files.locator('li').nth(0)).toContainText('文件 1');
  await expect(files.locator('li').nth(1)).toContainText('文件 2');

  await page.click('[data-testid=add-link]');
  await expect(page.locator('.modal-head').last()).toContainText('关联其他路演');
  await page.fill('[data-testid=link-search]', 'E2E 路演');
  await expect(page.locator('[data-testid=link-option]')).toHaveCount(1);
  await page.locator('[data-testid=link-option]').click();
  await page.click('[data-testid=link-confirm]');
  const chips = page.locator('[data-testid=link-chips]');
  await expect(chips).toContainText('R1');
  await expect(chips).toContainText('E2E 路演');
  await expect(chips).toContainText('路演材料 · 3 页');
  // Esc in the picker closes only the picker.
  await page.click('[data-testid=add-link]');
  await expect(page.locator('[data-testid=link-option]:has-text("E2E 路演")')).toContainText('已关联');
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-testid=link-search]')).toHaveCount(0);
  await expect(page.locator('[data-testid=submit-create]')).toBeVisible();

  await page.click('[data-testid=submit-create]');
  await expect(page.locator('[data-testid=page-thumb]')).toHaveCount(3, { timeout: 30_000 });
  await expect(page.locator('[data-testid=composer-links]')).toContainText('R1');
  await page.click('[data-testid=tab-assets]');
  await expect(page.locator('[data-testid=links-section]')).toContainText('R1');
  await expect(page.locator('[data-testid=links-section]')).toContainText('E2E 路演');
  await expect(page.locator('.asset-list li:has-text("brief.txt")')).toContainText('文件 1');
  await expect(page.locator('.asset-list li:has-text("cover.png")')).toContainText('文件 2');

  // An edit links a template too; the next attachment is shown as 文件 3.
  await page.click('[data-testid=link-btn]');
  await page.locator('[data-testid=link-option]:has-text("E2E 模板")').first().click();
  await page.click('[data-testid=link-confirm]');
  await expect(page.locator('[data-testid=composer-new-links]')).toContainText('E2E 模板');
  await page.locator('[data-testid=attach-input]').setInputFiles({ name: 'extra.png', mimeType: 'image/png', buffer: PNG_1x1 });
  await expect(page.locator('.composer [data-testid=ref-file-list]')).toContainText('文件 3');
  await page.click('[data-testid=scope-seg] button:has-text("整份材料")');
  await page.fill('[data-testid=prompt-input]', '按 R2 的版式重排，并参考文件 1');
  await page.click('[data-testid=send-btn]');
  await expect(page.locator('[data-testid=composer-new-links]')).toHaveCount(0);
  await expect(page.locator('.tabs button:has-text("修改历史")')).toContainText('2', { timeout: 30_000 });
  await expect(page.locator('[data-testid=composer-links]')).toContainText('R2');
  await expect(page.locator('[data-testid=links-section]')).toContainText('R2');
  await expect(page.locator('.asset-list li:has-text("extra.png")')).toContainText('文件 3');

  page.once('dialog', (d) => d.accept());
  await page.locator('[data-testid=links-section] .link-chip:has-text("R2") button').click();
  await expect(page.locator('[data-testid=links-section] .link-chip')).toHaveCount(1);
  await expect(page.locator('[data-testid=links-section]')).not.toContainText('R2');

  // The linked deck itself was only read.
  expect((await (await page.request.get(`/api/projects/${sourceId}`)).json()).project.versionNo).toBe(sourceBefore);
});

test('the AI asks a question during generation; answering on the card resumes it', async () => {
  await page.goto('/templates');
  await page.click('[data-testid=create-btn]');
  await page.fill('input[name=name]', '提问模板');
  await page.fill('textarea[name=style]', '简约');
  await page.fill('textarea[name=notes]', 'ASK_ME');
  await page.click('[data-testid=submit-create]');
  await expect(page).toHaveURL(/\/p\//);
  const url = page.url();
  const card = page.locator('[data-testid=question-card]');
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card.locator('[data-testid=question-text]')).toHaveText('MOCK-QUESTION 面向谁？');
  await expect(card).toContainText('AI 提问');
  await expect(page.locator('[data-testid=question-pill]')).toBeVisible();
  await page.goto('/templates');
  await expect(page.locator('[data-testid=project-card]:has-text("提问模板") [data-testid=asking-badge]')).toBeVisible();
  await page.goto(url);
  await page.locator('[data-testid=question-option]:has-text("投资人")').click();
  await expect(card).toHaveCount(0);
  await expect(page.locator('[data-testid=page-thumb]')).toHaveCount(3, { timeout: 30_000 });
  await page.click('[data-testid=tab-files]');
  await expect(page.locator('[data-testid=file-content]')).toContainText('ASK-RESULT 用户回答：「投资人」');
});

test('an element edit changes the selection, then asks before changing the same thing on other pages', async () => {
  await page.click('.tabs button:has-text("修改历史")');
  await page.locator('[data-testid=page-thumb]').nth(1).click();
  await stage().locator('h1').click();
  await expect(page.locator('[data-testid=scope-chip]')).toHaveText('第 2 页 · 1 个元素');
  await page.fill('[data-testid=prompt-input]', 'SIMILAR 标题改成红色');
  await page.click('[data-testid=send-btn]');
  const card = page.locator('[data-testid=question-card]');
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card).toContainText('修改范围');
  await expect(card.locator('[data-testid=question-text]')).toContainText('MOCK-SIMILAR 其他页面也有同样的标题');
  await expect(card.locator('[data-testid=question-option]')).toHaveText(['全部修改', '只改选中的']);
  await card.locator('[data-testid=question-option]:has-text("全部修改")').click();
  await expect(historyItems()).toHaveCount(2, { timeout: 30_000 });
  await expect(stage().locator('h1')).toHaveText('SIMILAR-DONE');
  await expect(page.locator('[data-testid=page-thumb]').nth(0).frameLocator('iframe').locator('h1')).toHaveText('SIMILAR-DONE');
  await expect(page.locator('[data-testid=page-thumb]').nth(2).frameLocator('iframe').locator('h1')).toHaveText('SIMILAR-DONE');
});

test('history shows the time, tokens and output speed of each AI change; the progress line shows tokens live', async () => {
  await page.goto(deckUrl);
  await page.click('.tabs button:has-text("修改历史")');
  const before = await historyItems().count();
  await page.click('[data-testid=scope-seg] button:has-text("整份材料")');
  await page.fill('[data-testid=prompt-input]', '统一一下字号');
  await page.click('[data-testid=send-btn]');
  await expect(page.locator('.job-item [data-testid=job-progress]')).toContainText(/输入 [\d,]+ \/ 输出 [\d,]+ tokens/, { timeout: 20_000 });
  await expect(historyItems()).toHaveCount(before + 1, { timeout: 30_000 });
  const cost = historyItems().first().locator('[data-testid=hist-cost]');
  await expect(cost).toContainText(/耗时 [\d.]+ 秒 · \d+ 次调用 · 输入 [\d,]+ \/ 输出 [\d,]+ tokens/);
  // The first version was generated with streamed pages, so its output speed is known.
  await expect(historyItems().last().locator('[data-testid=hist-cost]')).toContainText('tok/s');
});

test('a failed edit stays in the history, and another user retries it', async () => {
  await page.goto(deckUrl);
  await page.click('.tabs button:has-text("修改历史")');
  const versions = await historyItems().count();
  await page.click('[data-testid=scope-seg] button:has-text("整份材料")');
  await page.fill('[data-testid=prompt-input]', 'FAIL_ONCE 标题加粗');
  await page.click('[data-testid=send-btn]');
  const failed = page.locator('[data-testid=history-failed]');
  await expect(failed).toHaveCount(1, { timeout: 30_000 });
  await expect(failed).toContainText('FAIL_ONCE 标题加粗');
  await expect(failed).toContainText('model overloaded');
  await expect(failed).toContainText('管理员');
  await expect(failed.locator('[data-testid=hist-cost]')).toContainText('2 次调用');
  await expect(page.locator('.toast-error')).toContainText('已记入修改历史');
  await expect(page.locator('.tabs')).toContainText('1 失败');

  await page.goto('/decks');
  await logout();
  await login('carol', 'carol123');
  await page.goto(deckUrl);
  await expect(failed.locator('[data-testid=retry-btn]')).toBeVisible();
  await failed.locator('[data-testid=retry-btn]').click();
  await expect(failed.locator('[data-testid=retried]')).toHaveText('已重试');
  await expect(failed.locator('[data-testid=retry-btn]')).toHaveCount(0);
  await expect(historyItems()).toHaveCount(versions + 1, { timeout: 30_000 });
  await expect(historyItems().first()).toContainText('卡罗尔');
  await expect(historyItems().first()).toContainText('FAIL_ONCE 标题加粗');
  await expect(page.locator('.tabs')).not.toContainText('失败');
});

test('the dashboard marks a project being edited; admins follow live and past sessions', async () => {
  await page.goto('/decks');
  await logout();
  await login('admin', 'admin123');
  await page.goto(deckUrl);
  const deckName = (await page.locator('.editor-title').textContent())!.trim();
  await page.click('[data-testid=scope-seg] button:has-text("整份材料")');
  await page.fill('[data-testid=prompt-input]', 'ASK_ME 会话测试');
  await page.click('[data-testid=send-btn]');
  await expect(page.locator('[data-testid=question-card]')).toBeVisible({ timeout: 30_000 });

  await page.goto('/decks');
  const card = page.locator(`[data-testid=project-card]:has-text("${deckName}")`);
  await expect(card.locator('[data-testid=busy-badge] .spinner')).toBeVisible();
  await expect(page.locator('[data-testid=busy-badge]')).toHaveCount(1);

  await page.click('[data-testid=nav-sessions]');
  await expect(page.locator('[data-testid=live-count]')).toHaveText('1');
  const row = page.locator('[data-testid=session-row]');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('ASK_ME 会话测试');
  await expect(row).toContainText('等待回答：MOCK-QUESTION');
  await expect(row).toContainText(deckName);
  await expect(row).toContainText('Mock LLM');
  await row.click();
  await expect(page.locator('[data-testid=session-call]').first()).toContainText('成功');

  await page.goto(deckUrl);
  await page.locator('[data-testid=question-option]:has-text("蓝色")').click();
  await expect(page.locator('[data-testid=question-card]')).toHaveCount(0);
  await expect(historyItems().first()).toContainText('ASK_ME 会话测试', { timeout: 30_000 });
  await page.goto('/decks');
  await expect(page.locator('[data-testid=busy-badge]')).toHaveCount(0);

  await page.click('[data-testid=nav-sessions]');
  await expect(page.locator('[data-testid=live-count]')).toHaveText('0');
  await page.click('[data-testid=sessions-history]');
  const done = page.locator('[data-testid=session-row]:has-text("ASK_ME 会话测试")');
  await expect(done).toContainText('完成');
  await expect(page.locator('[data-testid=session-row]:has-text("FAIL_ONCE")')).toHaveCount(2);
  await expect(page.locator('[data-testid=session-row]:has-text("FAIL_ONCE"):has-text("model overloaded")')).toContainText('失败');
  await expect(page.locator('[data-testid=session-row]:has-text("FAIL_ONCE"):has-text("已保存")')).toContainText('重试');
  await expect(page.locator('[data-testid=session-row]').last()).toContainText('tok/s');
  await done.click();
  await expect(page.locator('[data-testid=session-call]').nth(1)).toBeVisible();
});

test('model access page shows usage with output speed above the generation settings, and the parallel limit', async () => {
  await page.click('nav >> text=模型接入');
  const usage = page.locator('[data-testid=usage-card]');
  await expect(usage).toBeVisible();
  const usageTop = (await usage.boundingBox())!.y;
  const settingsTop = (await page.locator('h3:has-text("生成设置")').boundingBox())!.y;
  expect(usageTop).toBeLessThan(settingsTop);
  const all = usage.locator('[data-testid=model-stats]');
  await expect(all.locator('[data-testid=model-stats-row] td:first-child')).toHaveText(['Mock LLM', 'Backup']);
  await expect(all.locator('[data-testid=model-speed]', { hasText: 'tok/s' }).first()).toBeVisible();
  // Everything in this run happened today, so the last 3 days match the all-time totals.
  const recent = usage.locator('[data-testid=usage-recent]');
  await expect(recent).toContainText('最近 3 天');
  await expect(recent.locator('[data-testid=recent-model-stats] [data-testid=model-stats-row] td:first-child')).toHaveText(['Mock LLM', 'Backup']);
  await expect(recent.locator('[data-testid=recent-model-stats] tr').nth(1)).toHaveText((await all.locator('tr').nth(1).textContent())!);
  await expect(recent.locator('[data-testid=recent-user-usage] [data-testid=user-usage-row]')).toHaveCount(
    await usage.locator('[data-testid=user-usage] [data-testid=user-usage-row]').count(),
  );
  // The charts show one bar group per day, today last, with its numbers on hover.
  await expect(usage.locator('[data-testid=chart-tokens-day]')).toHaveCount(14);
  await usage.locator('[data-testid=chart-tokens-day]').last().hover();
  await expect(usage.locator('[data-testid=chart-tokens-tip]')).toContainText(/输入 [\d,]+/);
  await expect(usage.locator('[data-testid=chart-tokens-tip]')).toContainText(/任务 [1-9]/);
  await usage.locator('[data-testid=chart-speed-day]').last().hover();
  await expect(usage.locator('[data-testid=chart-speed-tip]')).toContainText('tok/s');
  await usage.locator('[data-testid=chart-range] button', { hasText: '7 天' }).click();
  await expect(usage.locator('[data-testid=chart-speed-day]')).toHaveCount(7);
  const row = page.locator('[data-testid=endpoint-row]').first();
  await expect(row.locator('[data-testid=endpoint-concurrency]')).toHaveText('0 / 不限');
  await row.locator('button:has-text("编辑")').click();
  await page.fill('[data-testid=ep-max-concurrency]', '2');
  await page.click('[data-testid=save-endpoint]');
  await expect(row.locator('[data-testid=endpoint-concurrency]')).toHaveText('0 / 2');
});

test('an endpoint can bypass the system proxy; the parallel test sends up to 5 requests at once and sets the limit', async () => {
  const row = page.locator('[data-testid=endpoint-row]').first();
  await row.locator('button:has-text("编辑")').click();
  await expect(page.locator('[data-testid=ep-use-proxy]')).toBeChecked();
  await expect(page.locator('[data-testid=proxy-hint]')).toContainText('服务器未配置系统代理');
  await page.click('.modal button:has-text("取消")');

  // As if the server ran behind a proxy: a local model address gets a warning until the endpoint connects directly.
  const list = '**/api/llm/endpoints';
  await page.route(list, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), systemProxy: 'http://***@proxy.corp:8080' } });
  });
  await page.reload();
  await row.locator('button:has-text("编辑")').click();
  await expect(page.locator('[data-testid=proxy-hint]')).toContainText('经过代理 http://***@proxy.corp:8080');
  await expect(page.locator('[data-testid=proxy-local-warning]')).toBeVisible();
  await page.uncheck('[data-testid=ep-use-proxy]');
  await expect(page.locator('[data-testid=proxy-local-warning]')).toHaveCount(0);
  await page.click('[data-testid=save-endpoint]');
  await expect(row.locator('[data-testid=endpoint-direct]')).toHaveText('直连');
  await expect(page.locator('[data-testid=endpoint-direct]')).toHaveCount(1);
  await page.unroute(list);

  await row.locator('[data-testid=parallel-test]').click();
  const dialog = page.locator('.modal:has-text("并发测试 · Mock LLM")');
  await expect(dialog.locator('[data-testid=parallel-running]')).toBeVisible();
  await expect(row.locator('[data-testid=parallel-test]')).toBeDisabled();
  await expect(dialog.locator('[data-testid=parallel-result]')).toContainText('5 个请求都能同时处理', { timeout: 30_000 });
  const levels = dialog.locator('[data-testid=parallel-level]');
  await expect(levels).toHaveCount(5);
  await expect(levels.nth(4)).toContainText('5 / 5');
  await expect(levels.filter({ hasText: '✓ 并行' })).toHaveCount(5);
  // The mock answers in a moment, so the test lengthened the answer as far as it goes.
  await expect(dialog.locator('[data-testid=parallel-count]')).toHaveText('每个请求让模型从 1 数到 600');
  await expect(dialog).toContainText('当前并发上限：2');
  await expect(dialog.locator('[data-testid=apply-parallel]')).toHaveText('将并发上限设为 不限');
  await dialog.locator('[data-testid=apply-parallel]').click();
  await expect(dialog).toHaveCount(0);
  await expect(row.locator('[data-testid=endpoint-concurrency]')).toHaveText('0 / 不限');
  await expect(row.locator('[data-testid=endpoint-direct]')).toHaveText('直连');
});

test('a model that never writes the style files: generation carries on and the delivery check has them written', async () => {
  await page.goto('/templates');
  await page.click('[data-testid=create-btn]');
  await page.fill('input[name=name]', '缺样式模板');
  await page.fill('textarea[name=style]', '简约');
  await page.fill('textarea[name=notes]', 'NO_CSS');
  await page.click('[data-testid=submit-create]');
  await expect(page).toHaveURL(/\/p\//);
  await expect(page.locator('[data-testid=page-thumb]')).toHaveCount(3, { timeout: 60_000 });
  await expect(page.locator('.toast-success')).toContainText('交付检查通过（修复 1 轮）');
  await page.click('[data-testid=tab-files]');
  await expect(page.locator('[data-testid=files-panel]')).toContainText('styles/theme.css');
  await page.locator('[data-testid=file-item]:has-text("theme.css")').click();
  await expect(page.locator('[data-testid=file-content]')).toContainText('CHECK-WROTE-STYLES');
});

test('errors the model never fixes fail the generation after three fix rounds, with the problems listed', async () => {
  await page.goto('/templates');
  await page.click('[data-testid=create-btn]');
  await page.fill('input[name=name]', '修不好的模板');
  await page.fill('textarea[name=style]', '简约');
  await page.fill('textarea[name=notes]', 'BAD_IMG CHECK_STUBBORN');
  await page.click('[data-testid=submit-create]');
  await expect(page).toHaveURL(/\/p\//);
  await expect(page.locator('.gen-state h2')).toHaveText('生成失败', { timeout: 60_000 });
  await expect(page.locator('.gen-state .error-box')).toContainText('交付检查 4 次未通过（已交回模型修复 3 次）');
  await expect(page.locator('.gen-state .error-box')).toContainText('图片无法加载');
  await expect(page.locator('[data-testid=regenerate-btn]')).toBeVisible();
  await expect(page.locator('.gen-state')).toContainText('已失败 1 次');
});

/** The mock model comes back after going offline (OFFLINE_* markers in server/test/mockLlm.ts). */
async function mockOnline(on: Page = page) {
  const r = await on.request.get('/api/llm/endpoints');
  const ep = ((await r.json()).endpoints as { name: string; baseUrl: string }[]).find((e) => e.name === 'Mock LLM')!;
  expect((await on.request.post(`${new URL(ep.baseUrl).origin}/__mock/online`)).ok()).toBe(true);
}

test('one page batch fails while the others are written in parallel; continuing writes only the missing pages', async () => {
  await page.goto('/templates');
  await page.click('[data-testid=create-btn]');
  await page.fill('input[name=name]', '断线续做模板');
  await page.fill('textarea[name=style]', '简约');
  await page.fill('textarea[name=notes]', 'MANY_PAGES PAGE5_DOWN');
  await page.click('[data-testid=submit-create]');
  await expect(page).toHaveURL(/\/p\//);
  await expect(page.locator('[data-testid=job-progress]')).toContainText('页同时进行', { timeout: 30_000 });
  await expect(page.locator('.gen-state h2')).toHaveText('生成失败', { timeout: 60_000 });
  await expect(page.locator('.gen-state .error-box')).toContainText('第 5–6 页生成失败（每批已尝试 3 次），其余页面已完成并保存');
  await expect(page.locator('.gen-state .error-box')).toContainText('model offline (MOCK)');
  await expect(page.locator('.toast-error')).toContainText('已保存进度，可从中断处继续');
  await expect(page.locator('[data-testid=resume-generation-info]')).toContainText('已保存进度：已完成规划与 5/7 页');
  await expect(page.locator('[data-testid=regenerate-btn]')).toHaveText('从头重新生成');

  await mockOnline();
  await page.click('[data-testid=resume-generation-btn]');
  await expect(page.locator('.toast-info')).toContainText('正在从中断处继续：已完成规划与 5/7 页');
  await expect(page.locator('.gen-state h2')).toContainText('AI 正在生成');
  await expect(page.locator('[data-testid=job-progress]')).toContainText(/第 5|第 6 页|自检|交付检查/, { timeout: 30_000 });
  await expect(page.locator('[data-testid=page-thumb]')).toHaveCount(7, { timeout: 60_000 });
  await expect(page.locator('.toast-success')).toContainText('生成完成');
  await page.click('.tabs button:has-text("修改历史")');
  await expect(historyItems()).toHaveCount(1);
  await expect(page.locator('[data-testid=history-failed]')).toHaveCount(0);
  await expect(historyItems().first().locator('[data-testid=hist-cost]')).toContainText('中断后继续 1 次');
});

test('a failed edit keeps its progress only while it is the latest change; continuing it adds one history entry', async () => {
  await page.click('.tabs button:has-text("修改历史")');
  const failed = page.locator('[data-testid=history-failed]');
  await page.click('[data-testid=scope-seg] button:has-text("整份材料")');

  // An older failure loses its progress once a newer change is requested.
  await page.fill('[data-testid=prompt-input]', '先改一版 OFFLINE_IN_EDIT');
  await page.click('[data-testid=send-btn]');
  await expect(failed).toHaveCount(1, { timeout: 30_000 });
  await expect(failed.locator('[data-testid=resume-info]')).toHaveText('已保存进度：已进行 1 轮修改（1 处改动）');
  await page.fill('[data-testid=prompt-input]', '再改一版');
  await page.click('[data-testid=send-btn]');
  await expect(failed).toHaveCount(2, { timeout: 30_000 });
  await expect(page.locator('[data-testid=resume-btn]')).toHaveCount(0);
  await expect(failed.locator('[data-testid=retry-btn]')).toHaveText(['重试', '重试']);
  await mockOnline();

  await page.fill('[data-testid=prompt-input]', '改主色 OFFLINE_IN_EDIT');
  await page.click('[data-testid=send-btn]');
  await expect(failed).toHaveCount(3, { timeout: 30_000 });
  const latest = failed.first();
  await expect(latest).toContainText('改主色 OFFLINE_IN_EDIT');
  await expect(latest.locator('[data-testid=resume-info]')).toHaveText('已保存进度：已进行 1 轮修改（1 处改动）');
  await expect(latest.locator('[data-testid=retry-btn]')).toHaveText('从头重试');
  await expect(page.locator('.toast-error', { hasText: '已保存进度，可从中断处继续' }).last()).toBeVisible();

  await mockOnline();
  await latest.locator('[data-testid=resume-btn]').click();
  await expect(page.locator('.toast-info', { hasText: '正在从中断处继续' })).toBeVisible();
  await expect(failed).toHaveCount(2);
  await expect(historyItems()).toHaveCount(2, { timeout: 30_000 });
  await expect(historyItems().first()).toContainText('改主色 OFFLINE_IN_EDIT');
  await expect(historyItems().first().locator('[data-testid=hist-cost]')).toContainText('中断后继续 1 次');
  await expect(page.locator('.toast-success', { hasText: '修改已应用' })).toBeVisible();
});

test('admin allows MCP requests and issues a token; an MCP client creates a deck, then finds, updates and deletes it', async ({ baseURL }) => {
  let token = '';
  let id = 0;
  const mcp = async (method: string, params: Record<string, unknown> = {}) => {
    const res = await fetch(`${baseURL}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    return { status: res.status, body: await res.json() };
  };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const r = await mcp('tools/call', { name, arguments: args });
    expect(r.body.result.isError, JSON.stringify(r.body)).toBeFalsy();
    return r.body.result.structuredContent;
  };

  await page.goto('/users');
  const row = page.locator('[data-testid=user-row]:has-text("MCP 服务账户")');
  await expect(row).toContainText('mcp');
  await expect(row.locator('button:has-text("重置密码")')).toHaveCount(0);
  await expect(row.locator('[data-testid=mcp-toggle]')).not.toBeChecked();
  const card = page.locator('[data-testid=mcp-card]');
  await expect(card).toContainText('未允许 MCP 请求');
  await expect(card).toContainText('尚未生成');
  await expect(card.locator('[data-testid=mcp-url]')).toHaveText(`${baseURL}/mcp`);

  await card.locator('[data-testid=mcp-token]').click();
  const modal = page.locator('.modal:has-text("MCP 令牌")');
  await expect(modal).toContainText('令牌只显示这一次');
  await expect(modal).toContainText('「允许 MCP 请求」尚未开启');
  token = (await modal.locator('[data-testid=mcp-token-value]').textContent())!.trim();
  expect(token).toMatch(/^rs_mcp_/);
  await expect(modal).toContainText(`"Authorization": "Bearer ${token}"`);
  await modal.locator('[data-testid=mcp-token-done]').click();
  await expect(modal).toHaveCount(0);
  await expect(card.locator('[data-testid=mcp-token-hint]')).toContainText(`rs_mcp_…${token.slice(-4)}`);
  await expect(page.locator('body')).not.toContainText(token);

  expect((await mcp('tools/list')).status).toBe(403);
  await row.locator('[data-testid=mcp-toggle]').check();
  await expect(page.locator('.toast-success')).toContainText('已允许 MCP 请求');
  await expect(card).toContainText('已允许 MCP 请求');
  await page.reload();
  await expect(row.locator('[data-testid=mcp-toggle]')).toBeChecked();

  const { templates } = await tool('list_roadshow_templates', {});
  const template = templates.find((t: { name: string }) => t.name === 'E2E 模板 · 改名');
  expect(template.layoutCount).toBe(3);
  const created = await tool('create_roadshow_slides', {
    templateId: template.templateId,
    name: 'MCP 压测报告',
    content: '## 结果\n| 指标 | 基线 | v2 |\n|---|---|---|\n| p99 | 48 ms | 31 ms |\n图表见 latency.png',
    audience: '研发负责人',
    files: [
      { filename: 'latency.png', data: PNG_1x1.toString('base64') },
      { filename: 'results.csv', text: 'case,p99_ms\nbaseline,48\nv2,31\n' },
    ],
  });
  let status = created;
  for (let i = 0; i < 12 && status.status === 'generating'; i++) {
    status = await tool('get_roadshow_slides_status', { projectId: created.projectId, waitSeconds: 5 });
  }
  expect(status).toMatchObject({ status: 'ready', pageCount: 3 });
  expect(status.editorUrl).toBe(`${baseURL}/p/${created.projectId}`);

  await page.goto('/decks');
  const deck = page.locator('[data-testid=project-card]:has-text("MCP 压测报告")');
  await expect(deck).toContainText('MCP');
  await deck.click();
  await expect(page.locator('[data-testid=page-thumb]')).toHaveCount(3);
  await page.click('.tabs button:has-text("素材")');
  await expect(page.locator('.asset-list')).toContainText('latency.png');
  await expect(page.locator('.asset-list')).toContainText('results.csv');

  const found = await tool('list_roadshow_slides', { query: 'MCP 压测' });
  expect(found.decks.map((d: { projectId: string }) => d.projectId)).toEqual([created.projectId]);
  expect(found.decks[0]).toMatchObject({ createdBy: 'MCP', historyCount: 1 });
  expect((await tool('get_roadshow_slides', { projectId: created.projectId })).originalRequest.content).toContain('| p99 | 48 ms | 31 ms |');
  const update = await tool('update_roadshow_slides', {
    projectId: created.projectId,
    instructions: 'MCP-UPDATE 复测后 p99 降到 28 ms，按 rerun.csv 更新结果',
    files: [{ filename: 'rerun.csv', text: 'case,p99_ms\nv2.1,28\n' }],
  });
  expect(update.status).toBe('updating');
  status = update;
  for (let i = 0; i < 12 && status.status === 'updating'; i++) {
    status = await tool('get_roadshow_slides_status', { projectId: created.projectId, waitSeconds: 5 });
  }
  expect(status).toMatchObject({ status: 'ready', version: 2, lastRequest: { kind: 'update', status: 'done' } });
  await page.reload();
  await page.click('.tabs button:has-text("修改历史")');
  await expect(historyItems().first()).toContainText('v2');
  await expect(historyItems().first()).toContainText('MCP');
  await expect(historyItems().first()).toContainText('MCP-UPDATE');
  await page.click('.tabs button:has-text("素材")');
  await expect(page.locator('.asset-list')).toContainText('rerun.csv');

  expect(await tool('delete_roadshow_slides', { projectId: created.projectId })).toMatchObject({ deleted: true });
  await page.goto('/decks');
  await expect(page.locator('[data-testid=project-card]').first()).toBeVisible();
  await expect(page.locator('[data-testid=project-card]:has-text("MCP 压测报告")')).toHaveCount(0);

  await page.goto('/users');
  await row.locator('[data-testid=mcp-toggle]').uncheck();
  await expect(page.locator('.toast-success').last()).toContainText('已关闭 MCP 请求');
  expect((await mcp('tools/list')).status).toBe(403);
  await row.locator('[data-testid=mcp-toggle]').check();
  page.once('dialog', (d) => d.accept());
  await card.locator('[data-testid=mcp-revoke]').click();
  await expect(card).toContainText('尚未生成');
  expect((await mcp('tools/list')).status).toBe(401);
});

/** A page whose Notification is a recorder: permission is kept in localStorage, focus is up to the test. */
async function notifyPage(browser: Browser, opts: { insecure?: boolean } = {}) {
  const ctx = await browser.newContext();
  await ctx.addInitScript((insecure) => {
    const w = window as any;
    w.__notes = [];
    w.__focused = true;
    class FakeNotification {
      static get permission() {
        return localStorage.getItem('fake-permission') ?? 'default';
      }
      static async requestPermission() {
        w.__asked = (w.__asked ?? 0) + 1;
        localStorage.setItem('fake-permission', 'granted');
        return 'granted';
      }
      title: string;
      body: string;
      tag: string;
      icon: string;
      closed = false;
      onclick: (() => void) | null = null;
      constructor(title: string, o: { body: string; tag: string; icon: string }) {
        Object.assign(this, { title, body: o.body, tag: o.tag, icon: o.icon });
        w.__notes.push(this);
      }
      close() {
        this.closed = true;
      }
    }
    w.Notification = FakeNotification;
    document.hasFocus = () => w.__focused;
    if (insecure) Object.defineProperty(window, 'isSecureContext', { value: false });
  }, !!opts.insecure);
  const p = await ctx.newPage();
  await p.goto('/login');
  await p.fill('input[name=username]', 'admin');
  await p.fill('input[name=password]', 'admin123');
  await p.click('button:has-text("登录")');
  await expect(p.locator('[data-testid=user-menu]')).toBeVisible();
  return p;
}

const notes = (p: Page) => p.evaluate(() => (window as any).__notes.map((n: any) => ({ title: n.title, body: n.body, tag: n.tag, icon: n.icon })));
const call = (p: Page, method: string, url: string, body?: unknown) =>
  p.evaluate(
    async ([method, url, body]) => {
      const r = await fetch(url as string, { method: method as string, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      return r.json();
    },
    [method, url, body] as const,
  );
const waitDone = async (p: Page, jobId: string) => {
  await expect.poll(async () => (await call(p, 'GET', `/api/jobs/${jobId}`)).job.status, { timeout: 60_000 }).toMatch(/done|error/);
};

test('asks once for browser notifications, then notifies when my task finishes or the AI asks; switchable in the user menu', async ({ browser }) => {
  test.slow();
  const p = await notifyPage(browser);
  const banner = p.locator('[data-testid=notify-banner]');
  await expect(banner).toContainText('开启浏览器通知？');
  await p.click('[data-testid=notify-enable]');
  await expect(banner).toHaveCount(0);
  await expect(p.locator('.toast-success').last()).toContainText('已开启任务通知');
  expect(await p.evaluate(() => (window as any).__asked)).toBe(1);
  expect(await notes(p)).toEqual([expect.objectContaining({ title: '任务通知已开启', icon: '/notification-icon.png' })]);
  await p.reload();
  await expect(p.locator('[data-testid=user-menu]')).toBeVisible();
  await expect(banner).toHaveCount(0);
  await p.click('[data-testid=user-menu]');
  await expect(p.locator('[data-testid=notify-toggle]')).toBeChecked();
  await expect(p.locator('[data-testid=notify-hint]')).toHaveText('任务完成时提醒你');
  await p.click('[data-testid=user-menu]');

  // In the background: the AI's question, then the finished generation; clicking opens the project.
  await p.evaluate(() => ((window as any).__focused = false));
  const created = await call(p, 'POST', '/api/projects', { type: 'template', name: '通知模板', style: '简约', notes: 'ASK_ME' });
  const projectId = created.project.id as string;
  await expect.poll(() => notes(p), { timeout: 30_000 }).toContainEqual(
    expect.objectContaining({ title: 'AI 在等你回答', body: '「通知模板」：MOCK-QUESTION 面向谁？' }),
  );
  const { job } = await call(p, 'GET', `/api/jobs/${created.job.id}`);
  await call(p, 'POST', `/api/jobs/${job.id}/answer`, { questionId: job.question.id, choice: 0 });
  await expect.poll(() => notes(p), { timeout: 60_000 }).toContainEqual({
    title: '模板生成完成',
    body: '「通知模板」已生成，点击打开查看',
    tag: `rs-job-${job.id}`,
    icon: '/notification-icon.png',
  });
  await p.evaluate((tag) => (window as any).__notes.find((n: any) => n.tag === tag).onclick(), `rs-job-${job.id}`);
  await expect(p).toHaveURL(new RegExp(`/p/${projectId}$`));
  await expect(p.locator('[data-testid=page-thumb]')).toHaveCount(3);
  expect(await p.evaluate((tag) => (window as any).__notes.find((n: any) => n.tag === tag).closed, `rs-job-${job.id}`)).toBe(true);

  // Looking at the project's editor: its own toast says it, no notification.
  await p.evaluate(() => ((window as any).__focused = true));
  const before = (await notes(p)).length;
  await p.click('[data-testid=scope-seg] button:has-text("整份材料")');
  await p.fill('[data-testid=prompt-input]', '标题再醒目一些');
  await p.click('[data-testid=send-btn]');
  await expect(p.locator('.toast-success').last()).toContainText('修改已应用', { timeout: 30_000 });
  await p.waitForTimeout(4000);
  expect(await notes(p)).toHaveLength(before);

  // On another page, even with the window focused, my edit finishing is notified.
  await p.click('text=← 返回');
  await expect(p.locator('[data-testid=project-card]:has-text("通知模板")')).toBeVisible();
  const edit = await call(p, 'POST', `/api/projects/${projectId}/edit`, { prompt: '配色换成深蓝', scope: 'global' });
  await expect.poll(() => notes(p), { timeout: 30_000 }).toContainEqual(
    expect.objectContaining({ title: '修改已应用', body: '「通知模板」：配色换成深蓝', tag: `rs-job-${edit.job.id}` }),
  );

  // A failed edit continued from its saved progress is notified again when it finishes.
  const cut = await call(p, 'POST', `/api/projects/${projectId}/edit`, { prompt: '加粗标题 OFFLINE_IN_EDIT', scope: 'global' });
  await expect.poll(() => notes(p), { timeout: 30_000 }).toContainEqual(
    expect.objectContaining({ title: '修改失败', tag: `rs-job-${cut.job.id}` }),
  );
  await mockOnline(p);
  expect((await call(p, 'POST', `/api/jobs/${cut.job.id}/resume`, {})).job.resumeCount).toBe(1);
  await expect.poll(() => notes(p), { timeout: 30_000 }).toContainEqual(
    expect.objectContaining({ title: '修改已应用', body: '「通知模板」：加粗标题 OFFLINE_IN_EDIT', tag: `rs-job-${cut.job.id}-1` }),
  );

  // Switched off in the user menu: nothing more, and it stays off after a reload.
  await p.click('[data-testid=user-menu]');
  await p.locator('[data-testid=notify-toggle]').uncheck();
  await expect(p.locator('[data-testid=notify-hint]')).toHaveText('已关闭');
  await expect(p.locator('.toast-info').last()).toContainText('已关闭任务通知');
  await p.click('[data-testid=user-menu]');
  await p.evaluate(() => ((window as any).__focused = false));
  const count = (await notes(p)).length;
  const quiet = await call(p, 'POST', `/api/projects/${projectId}/edit`, { prompt: '字号统一', scope: 'global' });
  await waitDone(p, quiet.job.id);
  await p.waitForTimeout(3500);
  expect(await notes(p)).toHaveLength(count);
  await p.reload();
  await p.click('[data-testid=user-menu]');
  await expect(p.locator('[data-testid=notify-toggle]')).not.toBeChecked();
  await expect(banner).toHaveCount(0);

  // Blocked in the browser's site settings: no banner, and the switch says why.
  await p.evaluate(() => localStorage.setItem('fake-permission', 'denied'));
  await p.reload();
  await p.click('[data-testid=user-menu]');
  await expect(p.locator('[data-testid=notify-toggle]')).toBeDisabled();
  await expect(p.locator('[data-testid=notify-hint]')).toHaveText('已被浏览器阻止，请在网站设置中允许');
  await p.context().close();
});

test('"not now" on the banner asks nothing; notifications can be turned on later from the user menu, and need HTTPS', async ({ browser }) => {
  const p = await notifyPage(browser);
  await p.click('[data-testid=notify-later]');
  await expect(p.locator('[data-testid=notify-banner]')).toHaveCount(0);
  await expect(p.locator('.toast-info').last()).toContainText('之后可在右上角头像菜单开启任务通知');
  expect(await p.evaluate(() => (window as any).__asked)).toBeUndefined();
  await p.reload();
  await expect(p.locator('[data-testid=user-menu]')).toBeVisible();
  await expect(p.locator('[data-testid=notify-banner]')).toHaveCount(0);
  await p.click('[data-testid=user-menu]');
  await expect(p.locator('[data-testid=notify-hint]')).toHaveText('已关闭');
  await p.locator('[data-testid=notify-toggle]').check();
  await expect(p.locator('[data-testid=notify-toggle]')).toBeChecked();
  expect(await p.evaluate(() => (window as any).__asked)).toBe(1);
  expect(await notes(p)).toEqual([expect.objectContaining({ title: '任务通知已开启' })]);
  await p.context().close();

  const insecure = await notifyPage(browser, { insecure: true });
  await expect(insecure.locator('.page-head')).toBeVisible();
  await expect(insecure.locator('[data-testid=notify-banner]')).toHaveCount(0);
  await insecure.click('[data-testid=user-menu]');
  await expect(insecure.locator('[data-testid=notify-toggle]')).toBeDisabled();
  await expect(insecure.locator('[data-testid=notify-hint]')).toHaveText('需通过 HTTPS 或 localhost 访问');
  await expect(insecure.locator('[data-testid=notify-menu]')).toHaveAttribute('title', /chrome:\/\/flags/);
  await insecure.context().close();
});

async function signIn(p: Page, username: string, password: string) {
  await p.fill('input[name=username]', username);
  await p.fill('input[name=password]', password);
  await p.click('button:has-text("登录")');
}

test('share a deck: anyone with the link views it without signing in; signing in from the link opens the editor', async ({ browser }) => {
  const ownerCtx = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  const owner = await ownerCtx.newPage();
  owner.on('dialog', (d) => d.accept());
  await owner.goto('/login');
  await signIn(owner, 'admin', 'admin123');
  await expect(owner.locator('[data-testid=user-menu]')).toBeVisible();
  await owner.goto(deckUrl);
  const name = (await owner.locator('.editor-title').innerText()).trim();
  const pageCount = await owner.locator('[data-testid=page-thumb]').count();
  expect(pageCount).toBeGreaterThan(1);

  const shareBtn = owner.locator('[data-testid=share-btn]');
  await expect(shareBtn).toHaveText('分享');
  await shareBtn.click();
  await expect(owner.locator('.modal-head')).toContainText('分享路演材料');
  await owner.click('[data-testid=share-create]');
  const urlBox = owner.locator('[data-testid=share-url]');
  await expect(urlBox).toHaveValue(/\/s\/[A-Za-z0-9_-]{24}$/);
  const link = await urlBox.inputValue();
  expect(link.startsWith(new URL(owner.url()).origin)).toBe(true);
  await expect(owner.locator('.share-dialog')).toContainText('管理员 于');
  await owner.click('[data-testid=share-copy]');
  await expect(owner.locator('.toast-success').last()).toContainText('链接已复制');
  expect(await owner.evaluate(() => navigator.clipboard.readText())).toBe(link);
  await owner.keyboard.press('Escape');
  await expect(shareBtn).toHaveText('已分享');
  await owner.goto('/decks');
  await expect(owner.locator('[data-testid=shared-badge]')).toHaveCount(1);
  await expect(owner.locator('[data-testid=project-card]', { has: owner.locator('[data-testid=shared-badge]') })).toContainText(name);

  // No account: the deck opens read-only, with pages, keyboard paging and a full-screen show.
  const anon = await (await browser.newContext()).newPage();
  await anon.goto(link);
  await expect(anon).toHaveURL(link);
  await expect(anon.locator('[data-testid=share-title]')).toHaveText(name);
  await expect(anon.locator('[data-testid=user-menu]')).toHaveCount(0);
  await expect(anon.locator('[data-testid=share-edit]')).toHaveCount(0);
  await expect(anon.locator('[data-testid=share-thumb]')).toHaveCount(pageCount);
  await expect(anon.frameLocator('[data-testid=share-stage] iframe').locator('section.slide')).toBeVisible();
  const indicator = anon.locator('[data-testid=share-indicator]');
  await expect(indicator).toHaveText(`第 1 / ${pageCount} 页`);
  await expect(anon.locator('[data-testid=share-prev]')).toBeDisabled();
  await anon.click('[data-testid=share-next]');
  await expect(indicator).toHaveText(`第 2 / ${pageCount} 页`);
  await anon.keyboard.press('End');
  await expect(indicator).toHaveText(`第 ${pageCount} / ${pageCount} 页`);
  await anon.locator('[data-testid=share-thumb]').first().click();
  await expect(indicator).toHaveText(`第 1 / ${pageCount} 页`);
  await anon.click('[data-testid=share-present]');
  const stageBox = anon.locator('[data-testid=share-stage]');
  await expect(stageBox).toHaveClass(/presenting/);
  await stageBox.click();
  await expect(indicator).toHaveText(`第 2 / ${pageCount} 页`);
  await anon.keyboard.press('ArrowLeft');
  await expect(indicator).toHaveText(`第 1 / ${pageCount} 页`);
  await anon.click('[data-testid=share-exit]');
  await expect(stageBox).not.toHaveClass(/presenting/);

  // Signing in from the link goes straight on to the editor, where the visitor can edit.
  await anon.click('[data-testid=share-login]');
  await expect(anon).toHaveURL(/\/login$/);
  await signIn(anon, 'carol', 'carol123');
  await expect(anon).toHaveURL(deckUrl);
  await expect(anon.locator('[data-testid=prompt-input]')).toBeVisible();
  await anon.locator('.editor-title').click();
  await anon.fill('.name-input', `${name} · 共享`);
  await anon.keyboard.press('Enter');
  await expect(anon.locator('.editor-title')).toHaveText(`${name} · 共享`);
  // Already signed in: the link shows the change and offers the editor.
  await anon.goto(link);
  await expect(anon.locator('[data-testid=share-title]')).toHaveText(`${name} · 共享`);
  await anon.click('[data-testid=share-edit]');
  await expect(anon).toHaveURL(deckUrl);

  // Resetting stops the old link; closing stops sharing altogether.
  await owner.goto(deckUrl);
  await owner.click('[data-testid=share-btn]');
  await owner.click('[data-testid=share-reset]');
  await expect(urlBox).not.toHaveValue(link);
  const link2 = await urlBox.inputValue();
  const stranger = await (await browser.newContext()).newPage();
  await stranger.goto(link);
  await expect(stranger.locator('.share-empty')).toContainText('分享链接无效或已被关闭');
  await stranger.goto(link2);
  await expect(stranger.locator('[data-testid=share-title]')).toHaveText(`${name} · 共享`);
  await owner.click('[data-testid=share-stop]');
  await expect(owner.locator('[data-testid=share-create]')).toBeVisible();
  await owner.keyboard.press('Escape');
  await expect(owner.locator('[data-testid=share-btn]')).toHaveText('分享');
  await stranger.reload();
  await expect(stranger.locator('.share-empty')).toContainText('分享链接无效或已被关闭');

  for (const p of [owner, anon, stranger]) await p.context().close();
});

test('decks go in folders: create folders and decks inside them, move decks by dialog or drag, delete a folder', async ({ browser }) => {
  const p = await (await browser.newContext()).newPage();
  p.on('dialog', (d) => d.accept());
  await p.goto('/login');
  await signIn(p, 'admin', 'admin123');
  await p.goto('/decks');
  const crumbs = p.locator('[data-testid=crumbs]');
  await expect(crumbs).toHaveText('全部材料');
  const folderCard = (name: string) => p.locator('[data-testid=folder-card]', { hasText: name });

  await p.click('[data-testid=new-folder-btn]');
  await p.fill('[data-testid=folder-name]', 'E2E 文件夹');
  await p.click('[data-testid=folder-save]');
  await expect(folderCard('E2E 文件夹')).toContainText('0 份材料');
  await p.click('[data-testid=new-folder-btn]');
  await p.fill('[data-testid=folder-name]', 'e2e 文件夹');
  await p.click('[data-testid=folder-save]');
  await expect(p.locator('.toast-error').last()).toContainText('已有名为');
  await p.keyboard.press('Escape');

  await folderCard('E2E 文件夹').click();
  await expect(p).toHaveURL(/\/decks\?folder=/);
  const folderUrl = p.url();
  await expect(crumbs).toContainText('全部材料/E2E 文件夹');
  await expect(p.locator('.empty')).toContainText('这个文件夹还是空的');
  await p.click('[data-testid=new-folder-btn]');
  await p.fill('[data-testid=folder-name]', '子文件夹');
  await p.click('[data-testid=folder-save]');
  await expect(folderCard('子文件夹')).toBeVisible();

  // A deck made inside the folder is saved there; the editor's back button returns to it.
  await p.click('[data-testid=create-btn]');
  await p.locator('[data-testid=template-option]', { hasText: 'E2E 模板 · 改名' }).click();
  await p.click('[data-testid=next-step]');
  await expect(p.locator('[data-testid=create-folder] option:checked')).toContainText('E2E 文件夹');
  await p.fill('input[name=name]', 'E2E 文件夹里的材料');
  await p.fill('textarea[name=content]', '季度回顾');
  await p.click('[data-testid=submit-create]');
  await expect(p).toHaveURL(/\/p\//);
  await expect(p.locator('[data-testid=page-thumb]')).toHaveCount(3, { timeout: 30_000 });
  await p.click('a:has-text("← 返回")');
  await expect(p).toHaveURL(folderUrl);
  const deck = p.locator('[data-testid=project-card]', { hasText: 'E2E 文件夹里的材料' });
  await expect(deck).toBeVisible();

  // Not at the top level, but search looks in every folder and says where the deck is.
  await crumbs.locator('button:has-text("全部材料")').click();
  await expect(folderCard('E2E 文件夹')).toContainText('1 份材料 · 1 个文件夹');
  await expect(deck).toHaveCount(0);
  await p.fill('.search', '文件夹里的');
  await expect(deck.locator('[data-testid=card-folder]')).toHaveText('📁 E2E 文件夹');
  await p.fill('.search', '');

  // Move to the top level with the dialog, then drag it onto the subfolder.
  await p.goto(folderUrl);
  await deck.hover();
  await deck.locator('[data-testid=card-move]').click();
  await p.selectOption('[data-testid=move-target]', '');
  await p.click('[data-testid=move-save]');
  await expect(p.locator('.toast-success').last()).toContainText('已移到「全部材料」');
  await expect(deck).toHaveCount(0);
  await crumbs.locator('button:has-text("全部材料")').click();
  await expect(deck).toBeVisible();
  await deck.dragTo(folderCard('E2E 文件夹'));
  await expect(p.locator('.toast-success').last()).toContainText('已移到「E2E 文件夹」');
  await expect(deck).toHaveCount(0);
  await folderCard('E2E 文件夹').click();
  await deck.dragTo(folderCard('子文件夹'));
  await expect(p.locator('.toast-success').last()).toContainText('已移到「E2E 文件夹 / 子文件夹」');
  await folderCard('子文件夹').click();
  await expect(crumbs).toContainText('全部材料/E2E 文件夹/子文件夹');
  await expect(deck).toBeVisible();
  // Dropping on a crumb moves it up.
  await deck.dragTo(crumbs.locator('button:has-text("E2E 文件夹")'));
  await expect(p.locator('.toast-success').last()).toContainText('已移到「E2E 文件夹」');

  // Deleting a folder keeps what it held, one level up.
  await crumbs.locator('button:has-text("E2E 文件夹")').click();
  await expect(deck).toBeVisible();
  await p.click('[data-testid=delete-current-folder]');
  await expect(p.locator('.toast-success').last()).toContainText('已删除文件夹');
  await expect(p).toHaveURL(/\/decks$/);
  await expect(deck).toBeVisible();
  await expect(folderCard('子文件夹')).toBeVisible();
  await folderCard('子文件夹').locator('[data-testid=folder-rename]').click();
  await p.fill('[data-testid=folder-name]', '改名的文件夹');
  await p.click('[data-testid=folder-save]');
  await expect(folderCard('改名的文件夹')).toBeVisible();
  await p.context().close();
});

test('archive decks and templates: they wait in a collapsed card, and archived templates are not offered for new decks', async ({ browser }) => {
  const p = await (await browser.newContext()).newPage();
  p.on('dialog', (d) => d.accept());
  await p.goto('/login');
  await signIn(p, 'admin', 'admin123');
  await p.goto('/decks');
  const section = p.locator('[data-testid=archived-section]');
  await expect(section).toHaveCount(0);
  const deck = p.locator('.page > .card-grid > [data-testid=project-card]', { hasText: 'E2E 文件夹里的材料' });
  await deck.hover();
  await deck.locator('[data-testid=card-archive]').click();
  await expect(p.locator('.toast-success').last()).toContainText('已归档');
  await expect(section).toContainText('已归档 1');
  // Collapsed until opened.
  const archivedCard = section.locator('[data-testid=project-card]', { hasText: 'E2E 文件夹里的材料' });
  await expect(archivedCard).toBeHidden();
  await section.locator('summary').click();
  await expect(archivedCard).toBeVisible();
  await expect(archivedCard).toContainText('管理员 归档于');
  await archivedCard.click();
  await expect(p.locator('[data-testid=archived-badge]')).toBeVisible();
  await p.goBack();
  await section.locator('summary').click();
  await archivedCard.hover();
  await archivedCard.locator('[data-testid=card-unarchive]').click();
  await expect(section).toHaveCount(0);
  await expect(deck).toBeVisible();

  await p.goto('/templates');
  const tpl = p.locator('.page > .card-grid > [data-testid=project-card]', { hasText: 'E2E 模板 · 改名' });
  await tpl.hover();
  await tpl.locator('[data-testid=card-archive]').click();
  await expect(tpl).toHaveCount(0);
  await expect(section).toContainText('归档的模板不会出现在新建路演材料的模板列表中');
  await p.goto('/decks');
  await p.click('[data-testid=create-btn]');
  await expect(p.locator('[data-testid=template-option]').first()).toBeVisible();
  await expect(p.locator('[data-testid=template-option]', { hasText: 'E2E 模板 · 改名' })).toHaveCount(0);
  await p.keyboard.press('Escape');
  await p.goto('/templates');
  await section.locator('summary').click();
  const archivedTpl = section.locator('[data-testid=project-card]', { hasText: 'E2E 模板 · 改名' });
  await archivedTpl.hover();
  await archivedTpl.locator('[data-testid=card-unarchive]').click();
  await expect(tpl).toBeVisible();
  await p.goto('/decks');
  await p.click('[data-testid=create-btn]');
  await expect(p.locator('[data-testid=template-option]', { hasText: 'E2E 模板 · 改名' })).toHaveCount(1);
  await p.context().close();
});
