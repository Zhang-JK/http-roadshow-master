import type { ChatMessage, ContentPart } from './llm.js';
import { assembleHtml, pageText, type DeckDoc, type ElementInfo } from './deck.js';
import { ADDITIONS_CSS, cssFiles, fileTree, joinCssFiles, nameFiles, README } from './files.js';

export interface AssetRef {
  id: string;
  filename: string;
  url: string;
  kind: 'image' | 'document';
  /** embed: may be placed in pages via <img>; reference: shown to the model only. */
  role?: 'embed' | 'reference';
  text?: string | null;
  dataUrl?: string;
  /** Page images exported from a presentation / PDF / HTML upload. */
  slides?: { page: number; dataUrl?: string }[];
  /** Id the read-only file tools know this file by (F1, F2, …); set when tools are available. */
  fileId?: string;
  /** Uploads: 1, 2, 3… in upload order (F1, F2, … to the user and the model). */
  uploadNo?: number;
  fileType?: string;
  /** Drawn by make_chart; `text` is the spec it was drawn from. */
  chart?: boolean;
}

/** Documents longer than this are only previewed inline; the model reads the rest through the file tools. */
const INLINE_CHARS = 6000;
const PREVIEW_CHARS = 1200;
const INLINE_TOTAL = 40_000;

export interface ImageBudget {
  embed: number;
  reference: number;
  slides: number;
}

const CREATE_BUDGET: ImageBudget = { embed: 8, reference: 8, slides: 24 };
const EDIT_BUDGET: ImageBudget = { embed: 4, reference: 6, slides: 12 };

interface ImagePlan {
  images: Set<string>;
  slides: Map<string, number>;
}

/** Decides which images fit the per-request budget so the text block and the attached images agree. */
function planImages(assets: AssetRef[], budget: ImageBudget): ImagePlan {
  const plan: ImagePlan = { images: new Set(), slides: new Map() };
  let embed = budget.embed;
  let reference = budget.reference;
  for (const a of assets) {
    if (a.kind !== 'image' || !a.dataUrl) continue;
    if (a.role === 'reference' ? reference-- > 0 : embed-- > 0) plan.images.add(a.id);
  }
  const decks = assets.filter((a) => a.slides?.some((s) => s.dataUrl));
  let left = budget.slides;
  decks.forEach((a, i) => {
    const fair = Math.ceil(left / (decks.length - i));
    const n = Math.min(a.slides!.length, fair);
    plan.slides.set(a.id, n);
    left -= n;
  });
  return plan;
}

/** Templates learn only the look of the uploads: their text is left out so it cannot be copied. */
function assetsBlock(assets: AssetRef[], plan?: ImagePlan, styleOnly = false): string {
  if (!assets.length) return '（无）';
  let inlineLeft = INLINE_TOTAL;
  return assets
    .map((a) => {
      const attached = plan?.images.has(a.id);
      const idTag = a.fileId ? `［file_id=${a.fileId}］` : '';
      const no = a.uploadNo ? `F${a.uploadNo}.` : '-';
      if (a.chart) {
        return `${no} 图表「${a.filename}」（make_chart 生成），可在页面中通过 <img src="${a.url}"> 使用；绘制参数：${(a.text ?? '').slice(0, 1500)}`;
      }
      if (a.kind === 'image') {
        if (a.role === 'reference') {
          return `${no} 参考图「${a.filename}」${idTag}：仅供参考（借鉴其版式、风格、配色或内容），不要把它嵌入页面${attached ? '（附图见后）' : ''}`;
        }
        return `${no} 图片「${a.filename}」${idTag}，可在页面中通过 <img src="${a.url}"> 使用${attached ? '（附图见后）' : ''}`;
      }
      const text = (a.text ?? '').trim();
      const shown = plan?.slides.get(a.id) ?? 0;
      const pages = a.slides?.length
        ? `共导出 ${a.slides.length} 页图片${shown ? `，${shown < a.slides.length ? `其中前 ${shown} 页` : '全部'}已附在后面` : ''}${
            a.fileId && shown < a.slides.length ? '，其余页面可用 view_page 查看' : ''
          }。这些页面图片仅供参考（借鉴其版式、风格与内容结构），不要嵌入页面。\n`
        : '';
      if (styleOnly) {
        return `${no} 参考文件「${a.filename}」${idTag}：仅作为风格参考。${pages || '\n'}文字内容已省略：模板只学习它的视觉风格与版式结构，不使用其中的项目名称、数据和文案。`;
      }
      let body: string;
      if (!text) body = '（无法提取文字）';
      else if (text.length <= Math.min(INLINE_CHARS, inlineLeft) || !a.fileId) {
        body = text.slice(0, a.fileId ? text.length : 40_000);
        inlineLeft -= body.length;
      } else {
        body = `${text.slice(0, PREVIEW_CHARS)}\n……（全文共 ${text.length} 字符，这里只显示开头；请用 read_text / search_files${a.fileType === 'html' ? ' / read_raw' : ''} 等工具按需读取）`;
      }
      return `${no} 文件「${a.filename}」${idTag}${pages ? '，' : ''}${pages}文字内容如下：\n<<<\n${body}\n>>>`;
    })
    .join('\n\n');
}

const TOOLS_NOTE = (final: string) => `

【只读文件工具】你可以调用工具读取上面列出的参考文件（全部只读，无法修改）：list_files 列出文件；read_text 分段或按页读取文字；read_raw 读取 HTML 等文本文件源码；search_files 搜索关键词；view_page 查看某一页的图片；list_archive / read_archive_entry 查看原始 PPTX/DOCX 内部（幻灯片 XML、演讲者备注、主题配色与字体、媒体图片）。
- 文件编号 F1、F2… 是上传顺序：用户说「文件 2」「第 2 个文件」「附件 2」「#2」「F2」都指 F2；用户也可能直接写文件名。调用工具时 file_id 可以写编号，也可以写文件名。
- 文件较大时请先搜索或按页读取关键内容，不要逐段读完整个文件；每次可并行调用多个工具。
- 信息足够后直接输出最终结果，${final}`;

const FILE_NO_NOTE = '\n\n（文件编号 F1、F2… 是上传顺序：用户说「文件 2」「第 2 个文件」「附件 2」「#2」时指 F2，也可能直接写文件名。）';

const toolsNote = (assets: AssetRef[], final = '最终回答仍然只包含一个 ```html 代码块。', styleOnly = false) =>
  assets.some((a) => a.fileId)
    ? `${TOOLS_NOTE(final)}${styleOnly ? '\n- 制作模板时只用 view_page 等查看参考页面的样式与版式（必要时读取主题配色与字体）；不要读取或照抄参考资料中的文字内容。' : ''}`
    : assets.some((a) => a.uploadNo)
      ? FILE_NO_NOTE
      : '';

/** What makes a template a template: placeholder content and a full set of general components. */
const TEMPLATE_RULES = (pageCount: number, refs: boolean) => `【模板只是模板，不是示例：所有内容都用占位符】
- 模板只提供版式与样式，不包含任何具体项目的信息。页面上的所有标题、正文、名称、数字、日期、图表数据都写成一看就是占位的文字，例如「演示标题」「副标题 / 一句话价值主张」「公司名称」「项目名称」「姓名」「职位」「YYYY 年 MM 月」「XX%」「¥X,XXX 万」「类别 A / B / C」「系列 1」「要点一：简要说明（不超过 20 字）」「此处放置产品截图」。不要写 lorem ipsum，也不要编造看起来真实的公司、人名或数据。${
  refs
    ? '\n- 用户上传的参考资料（PPT、PDF、图片）只用来学习视觉风格与版式结构：配色、字体气质、版式、装饰元素、信息层级、图表样式。不要照抄其中的公司名、产品名、项目细节、人名、数字或句子；参考里的每一项真实内容在模板中都换成对应的占位符。交付检查会比对参考资料，照搬的内容会被退回修改。'
    : ''
}
- 图表数据也是占位：用规整的示意数值画出形状（例如柱高 40 / 65 / 80 / 55），坐标轴、图例、数据标签写「类别 A」「系列 1」「XX%」等。
- README 的「需求」只记录模板的用途、受众与风格要求，不要记录参考资料中的项目内容；「页面规划」中每页的要点写这一页提供的版式与占位内容。
【模板要包含的通用组件】约 ${pageCount} 页；页数不够时可以在一页中组合多个组件，但每类至少出现一次：
- 封面、目录/议程、章节过渡页、结束/联系方式页
- 图文页：图片位置用带说明文字的占位框（如「图片占位 16:9」）
- 数据 KPI 卡片：大数字（XX%、X,XXX）加说明
- 图表（内联 SVG，至少 2 种）：柱状图、折线图、饼图/环形图
- 表格：<table>，表头加 3–5 行占位数据
- 流程图（步骤 + 箭头）与时间线/里程碑
- 对比：两栏对比或 2×2 矩阵
- 团队/组织架构：头像占位 + 姓名 + 职位
- Logo 位置一律用写着「Logo」的占位框，不要画任何图形 Logo
- 样式中为这些组件定义可复用的 class（如 .kpi、.chart、.data-table、.flow、.timeline、.compare、.team），后续生成材料时直接套用`;

function imageParts(assets: AssetRef[], plan: ImagePlan): ContentPart[] {
  const parts: ContentPart[] = [];
  for (const a of assets) {
    if (plan.images.has(a.id)) {
      parts.push(
        { type: 'text', text: a.role === 'reference' ? `参考图「${a.filename}」（仅供参考）：` : `素材图片「${a.filename}」（URL: ${a.url}）：` },
        { type: 'image_url', image_url: { url: a.dataUrl! } },
      );
    }
    const n = plan.slides.get(a.id) ?? 0;
    for (const s of (a.slides ?? []).slice(0, n)) {
      if (!s.dataUrl) continue;
      parts.push({ type: 'text', text: `「${a.filename}」第 ${s.page} 页：` }, { type: 'image_url', image_url: { url: s.dataUrl } });
    }
  }
  return parts;
}

const hasReferences = (assets: AssetRef[]) => assets.some((a) => a.role === 'reference' || a.slides?.length);

const LOGO_RULE =
  'Logo：公司、机构、产品与品牌的 Logo 绝不能自己画——不要用 SVG、CSS、艺术字或 emoji 拼出、仿制或“重绘”Logo。只用用户上传的、模板里已有的 Logo 素材，或用 find_logo 在网上找到的官方 Logo（提供该工具时）；都没有时用普通文字写出名称（模板中用写着「Logo」的占位框）。只有示意性的通用图标，或用户明确要求设计 / 绘制 Logo 时，才可以自己画。';

/** Pages that describe the same kind of thing (option 1/2/3, change 1/2/3) share one format. */
const SAME_KIND_RULE = (readme = true) =>
  `同类页面统一格式：结构相同、只是对象不同的一组页面（如「方案一 / 二 / 三」「代码改动 1 / 2 / 3」「各产品线」「各季度复盘」）必须使用同一种格式——相同的版式、区块及顺序、标题写法（如「方案 N：名称」）、数据呈现方式和 class，只换内容。${
    readme ? '在 README 中为每组同类页面写一份统一格式（版式、区块顺序、每个区块写什么、标题格式），并在样式中为它定义共用的 class；页面规划里注明这些页面套用哪份格式。' : '先为这组页面定好一种格式和共用的 class，再逐页套用。'
  }用户明确为各页分别指定了版式时，按用户的来。`;

/** The page plan: how many pages, what each is for, no two about the same thing. */
const PLAN_RULE = (readme = true) =>
  `页面精简、逻辑清楚：${
    readme ? 'README 的「页面规划」先写明总页数和整条逻辑线' : '动手前先定好总页数和整条逻辑线'
  }（各部分如何一步步衔接，如「背景 → 问题 → 方案对比 → 结果 → 下一步」），再逐页想清这一页在逻辑线中的作用（回答的一个问题或得出的一个结论）。${
    readme ? '写完自查' : '自查'
  }：任意两页不能讲同一个或高度相关的问题——有重叠就合并成一页，或明确分工、各讲一面；去掉可有可无的页面，不为凑页数拆分或重复内容（用户指定了页数时在其左右浮动）。整份材料要紧凑、读者顺着看下去就能懂。`;

/** What a deck's review checks besides the layout: the same three rules, as found in the result. */
export const DECK_REVIEW_POINTS = `- 页面之间没有重叠：没有两页讲同一个或高度相关的问题，每页在 README 逻辑线中的作用明确且各不相同，顺序读下来逻辑连贯；有重叠就合并或重新分工（同步更新 README 的页面规划）
- 同类页面（方案一 / 二 / 三、改动 1 / 2 / 3 等）格式统一：版式、区块顺序、标题写法、数据呈现与 class 一致，符合 README 中这组页面的统一格式
- Logo 都来自用户上传、模板或 find_logo，没有用 SVG / CSS / 艺术字自己画或仿制的 Logo（示意性的通用图标除外）；有的话换成真实 Logo，没有真实 Logo 时改为文字名称`;

const RULES = (doc: Pick<DeckDoc, 'width' | 'height'>, output: 'tools' | 'rewrite' | 'files') => `
【硬性技术规范 —— 必须严格遵守】
1. 材料以“页”为单位。每一页是一个 <section class="slide"> 元素，所有页面依次直接放在 <body> 下，不能嵌套。
2. 每页画幅固定为 ${doc.width}×${doc.height} 像素（${doc.width > doc.height ? '横向' : doc.width < doc.height ? '竖向' : '方形'}）。所有内容必须完全容纳在页面内，禁止溢出、禁止滚动，字号与留白要按这个像素尺寸设计（正文通常 28–40px，标题 56–110px）。
3. 页面尺寸、定位基础已由系统提供（.slide 已设置 width/height/position:relative/overflow:hidden），你不需要也不要修改 .slide 的宽高。
4. ${
  output === 'rewrite'
    ? '所有样式写在 <head> 中唯一的一个 <style> 内'
    : '项目由多个文件组成：README.md（需求与风格说明）、styles/*.css（全部页面共享的样式，按主题变量、组件等拆分）和每页一个 pages/*.html（只含一个 <section class="slide">）。样式写在 styles/ 下的 CSS 文件中，页面文件里不要写 <style>'
}，使用语义化的 class（例如 .cover-title、.kpi-card），尽量少用内联 style。可使用 CSS 变量定义主题色。
5. 禁止使用 <script>、<iframe>、外部 JS。图表请用内联 <svg> 或纯 CSS 实现（提供了 make_chart 工具时，有具体数据的图表用它绘制）。
6. 字体使用系统字体栈，例如 "PingFang SC","Microsoft YaHei","Noto Sans CJK SC","Helvetica Neue",Arial,sans-serif；如确需网络字体，只能通过 <link rel="stylesheet"> 引入 Google Fonts。
7. 图片：只能使用用户提供的素材 URL（见素材列表）、make_chart 返回的图表地址，或使用 CSS 渐变、内联 SVG 图形、emoji/图标字符做装饰。禁止编造外部图片链接。
   ${LOGO_RULE}
8. 不要使用 position:fixed，不要依赖视口单位（vw/vh），一律使用 px 或 %。材料需要导出为 PDF/PPT，因此不要使用 background-clip:text 渐变文字和 mix-blend-mode（导出时会出现瑕疵），强调文字请用纯色、text-shadow 或色块背景。
9. 已有元素上的 data-eid 与 data-page-id 属性是系统用于追踪修改历史的标识，修改时必须原样保留在对应元素上；新增元素不需要添加 data-eid。
10. ${
  output === 'tools'
    ? '本次通过工具直接修改已载入的草稿，不要在回复中输出 HTML 代码块；全部修改完成后，用一两句话说明做了哪些修改。'
    : output === 'files'
      ? '按要求输出文件，每个文件用 <file path="路径"> 与 </file> 包裹（内容直接写在其中，不要再套 ``` 代码块），文件之外不要输出解释文字。'
      : '输出内容只包含一个 ```html 代码块，不要输出任何解释文字。'
}`;

/** How the model delivers its work: a complete HTML block, or edits made with the draft tools. */
export type EditMode = 'tools' | 'rewrite';

const SYSTEM = (doc: Pick<DeckDoc, 'width' | 'height'>, output: EditMode | 'files' = 'rewrite') =>
  `你是一名顶级的演示文稿视觉设计师兼前端工程师，擅长制作投资路演、产品发布、商业汇报类的 HTML 演示材料。你的作品层次清晰、排版精致、配色专业，信息密度适中，适合投屏和打印。
${RULES(doc, output)}`;

/** Larger documents are listed page by page instead of sent in full; the model reads what it needs. */
const INLINE_DOC_CHARS = 60_000;

const ASK_LINE = '- 要求含糊、可以有几种明显不同的理解时，可以先用 ask_user 向用户确认（给出选项）；能自行判断的不要问\n';

/** Page and element edits: the selection first, then (with the user's consent) the same thing elsewhere. */
const SIMILAR_GUIDE = (scope: EditScope, explicitAll: boolean) => `
【先局部修改，再处理同类内容】
1. 先按要求修改${scope === 'element' ? '选中的元素' : '本页'}。
2. 然后检查其他页面有没有同类内容也该一起改：改了项目/公司/产品名称、日期、口径一致的数字等文字，用 find_elements（contains=原来的文字，不传 page 即搜索全部页面）查找；改了 Logo、图标、某类标题或卡片的颜色/样式，按相同的 class、标签或颜色查找（find_elements 的 selector，样式规则用 find_css）。只看与本次修改同类的内容，不要借机做无关的修改。
3. 找到了就调用 extend_scope：pages 填这些页码，summary 写清在哪些页面发现了什么。${
  explicitAll ? '用户的要求已明确包含全部同类内容，系统会直接开放，不会再询问。' : '系统会询问用户是否一起修改。'
}开放后再用工具修改这些页面（共享样式也会开放，改一条共享规则即可影响所有页面）；未开放就只保留局部修改，并在总结中提一句。
4. 没有同类内容就直接结束。`;

/** Whole-deck edits when edit_pages_in_parallel is offered. */
const PARALLEL_LINE = `
【工作流程：你负责规划与审阅，页面交给子任务并行修改】
1. 规划：先读 README，确定要改哪些页面、每页怎么改。需求、风格或页面规划有变化时先更新 README（「页面规划」写清总页数、逻辑线和每页的新内容要点，这是子任务的依据；页面之间不能讲同一个问题，同类页面在「同类页面格式」中有统一格式）；共享样式、页面的增删与排序也由你直接完成
2. 分派：要改写页面内容的修改，用 edit_pages_in_parallel 把这些页面分组（每组 1–6 页、各组不重复）交给子任务同时修改，每组写清每页的具体要求和要与其他页面保持一致的地方；同一组同类页面尽量交给同一个子任务，必须拆开时在每组的要求里写明它们共用的统一格式
3. 审阅：工具返回各组的结果、本轮改过的页面缩略图与布局检查，逐页审阅全部结果（细节用 render_pages）
4. 下一轮：仍有页面要返工或有遗漏时，再派一轮 edit_pages_in_parallel（只派这些页面，写清问题和改法）；零散的小问题直接用工具修改。全部满意后再总结；之后系统还会做自检与交付检查
只改一两处文字或样式这类很小的修改，直接用上面的工具完成即可，不必分派
`;

const TOOL_GUIDE = (scope: EditScope, ask = false, explicitAll = false, parallel = false) => `【修改方式】
草稿已载入为当前内容（项目文件见 read_draft），请用工具直接修改，只改与要求相关的部分，不要重新输出整份 HTML：
- 修改要符合 README.md 中记录的需求与风格约定
- 改文字、样式、属性，增删元素：edit_elements（用 data-eid 精确指定${scope === 'element' ? '，选中元素见上' : ''}，也可用 selector / contains；一次可改多个元素）
- 改样式规则或主题色：find_css 查找，edit_css 修改（CSS 变量在 :root 中）${
  scope === 'global' ? '' : `；共享样式只读，本页的样式请用内联 style，或新的 class（规则用 edit_css 或写入 ${ADDITIONS_CSS}）`
}
- 多处相同文字：replace_in_draft（path 指定文件；all_pages=true 时所有可修改页面一起替换）
- ${
  scope === 'global'
    ? '增删、复制、移动页面：write_file 新建 pages/名称.html（after 指定插入位置）、delete_file、duplicate_page、move_page；'
    : '本页内容过多时可用 rewrite_page 拆成多页，或用 write_file 新建页面文件（插在本页之后）；'
}只有需要重新设计整页时才用 rewrite_page 或 write_file 覆盖整页；一次只写一个文件，避免单次输出过长
- 如果用户的要求改变了 README 记录的需求、受众、风格约定或页面规划（例如换主色、改受众、增删章节），请用 replace_in_draft（path="README.md"）同步更新 README 的相应部分；修改记录由系统自动追加，不用写
- 增删、拆分或改名页面后，README 的「页面规划」要与实际的 pages/*.html 一致；新增的页面属于已有的一组同类页面时，按 README「同类页面格式」中的统一格式来写；不要新增与已有页面讲同一件事的页面（补充到那一页即可）
- 不要写 JavaScript（<script>、onclick 等会被移除）；动效用 CSS，图表用内联 SVG
- 修改后可用 render_pages 查看效果；结束前系统会做交付检查（组装 index.html、检查 README 与各文件），也可以自己先调用 check_project
${scope === 'global' && parallel ? PARALLEL_LINE : ''}${ask ? ASK_LINE : ''}${scope === 'global' ? '' : `${SIMILAR_GUIDE(scope, explicitAll)}\n`}全部完成后用一两句话说明做了哪些修改。`;

/** Generation: the model may clarify the brief before writing anything. */
export const ASK_NOTE =
  '【需求澄清】如果需求中有关键信息含糊或矛盾（例如受众或用途不明确、重点内容不清楚、页数与内容量明显不匹配、上传的资料与描述不一致），可以先调用 ask_user 向用户提问（一次一个问题，给出 2–4 个选项），得到回答后再输出文件；信息足够时不要提问，直接开始。';

/** Deck planning when make_chart is available: data gets charts, whether or not the layout has room. */
export const CHART_PLAN_NOTE =
  '【数据图表】用户提供了数据（正文中的表格、数字与统计结果，或 CSV / 表格等文件）时，凡是能用图表说明的内容（趋势、对比、构成、转化、增减拆解、分布等）都要在页面规划中安排图表：在对应页的内容要点里写明「图表：类型 + 用到的数据（具体数值）+ 要说明的结论」。所选模板或现有版式中没有图表位置也要安排：调整该页版式留出图表区域，或新增一页专门放图表。生成页面时会用 make_chart 工具按这些数据绘制。';

/** Writing or editing deck pages when make_chart is available. */
export const CHART_NOTE = `【图表工具 make_chart】页面要展示具体数据时，用 make_chart 绘制图表：传入图表类型、类别与数值、单位，以及 README 风格约定中的配色和字体（深色背景的页面文字用浅色）。工具返回 <img src="/api/assets/…"> 代码（这个地址是合法的素材地址）和一张预览图，把 <img> 放进页面。
- 按数据的特点选择图表类型（见工具说明）；一张图说明一个结论，结论写在页面标题或图注里；数值必须与用户提供的数据一致，不要编造
- 页面中没有预留图表位置也要放：调整版式（如左侧要点、右侧图表，或上方结论、下方图表），或新增一页；容器按返回的宽高比留足空间，图表不能被裁切、遮挡或溢出页面
- 已有的 make_chart 图表要改数据或样式时，重新调用 make_chart，再把 <img> 的 src 换成新地址
- 示意性的小图形与图标仍可用内联 SVG / CSS；有具体数据的图表优先用 make_chart`;

/** Writing or editing deck pages when find_logo is available. */
export const LOGO_NOTE = `【Logo 工具 find_logo / use_logo】页面要出现某家公司、机构或产品的 Logo（封面、页脚、客户 / 合作伙伴、竞品对比等），而用户和模板都没有提供时：先用 find_logo 查找（英文名或官方全称更容易找到，知道官网就填 domain），看预览确认是这家公司当前的官方 Logo、在页面背景上清晰可见，再用 use_logo 保存，把返回的 <img> 放进页面。README 或其他页面已经有这个 Logo 的地址时直接复用，不要重复查找。找不到时用文字写出名称，绝不自己画。`;

/** Planning a deck when find_logo is available: logos are found once and recorded for every page. */
export const LOGO_PLAN_NOTE = `【Logo】材料需要用到的公司、机构或产品 Logo（用户和模板没有提供的），在规划阶段就用 find_logo 查找、确认后用 use_logo 保存，并把返回的地址写进 README 的风格约定（如「Logo：<img src="/api/assets/…">，放在封面左上与每页页脚，高 48px」），之后各批页面直接使用同一个地址。找不到的写明「用文字名称」，不要自己画。`;

/** After a page batch: how its pages rendered, for the model that wrote them to check and correct. */
export function pageReviewNote(
  pages: { label: string; issues: { severity: 'error' | 'warning'; message: string }[] }[],
  round: number,
  deck = false,
): string {
  const found = pages
    .filter((p) => p.issues.length)
    .map((p) => `${p.label}：\n${p.issues.map((i) => `  ${i.severity === 'error' ? '✗' : '△'} ${i.message}`).join('\n')}`)
    .join('\n');
  const report = found ? `自动布局检查发现：\n${found}` : '自动布局检查没有发现问题，但它看不出视觉效果，请仍然对照截图检查。';
  const intro =
    round > 1
      ? `【页面自检】按你的修改重新渲染了这几页（${pages.map((p) => p.label).join('、')}），仍有问题，请继续修正。`
      : `【页面自检】下面是你刚写的页面在浏览器中的实际渲染效果（${pages.map((p) => p.label).join('、')}，截图按顺序附在后面），请像设计评审一样逐页检查。`;
  return `${intro}
${report}

检查要点：
- 文字超出页面、被容器裁切、相互重叠或被遮挡；字号过小、行距过挤；中英文换行是否难看（如单字成行）
- 图表与图片完整、清晰、比例合适，数据标签与图例可读，没有被拉伸、裁掉或溢出
- 版面平衡：留白、对齐、信息层级、配色与字体符合 README 的风格约定，页面不空也不过满
- 内容完整：本页规划的要点都在，没有遗留的占位文字或大片空白${
    deck
      ? `
- 同类页面与 README「同类页面格式」一致：版式、区块及顺序、标题写法相同，只换内容
- 公司 / 产品 Logo 是用户、模板或 find_logo 提供的真实图片（或文字名称），不能是自己用 SVG / CSS 画的图形`
      : ''
  }
需要修改的页面，输出修改后的完整页面文件（<file path="pages/…"> … </file>，路径不变；需要补充样式时输出 ${ADDITIONS_CSS}，只写新增或覆盖的规则，会追加在该文件末尾）；没有问题的页面不要输出。全部没有问题时只回复「无需修改」。`;
}

/** The messages with a note added to the first user message. */
export function withNote(messages: ChatMessage[], note: string): ChatMessage[] {
  const i = messages.findIndex((m) => m.role === 'user');
  if (i < 0) return messages;
  const m = messages[i];
  const content = typeof m.content === 'string' || !m.content ? `${m.content ?? ''}\n\n${note}` : [...m.content, { type: 'text' as const, text: note }];
  return messages.map((x, j) => (j === i ? { ...m, content } : x));
}

const README_LIMIT = 8000;

function readmeBlock(doc: DeckDoc): string {
  const r = (doc.readme ?? '').trim();
  const shown = r.length > README_LIMIT ? `${r.slice(0, README_LIMIT)}\n…（README 较长，其余部分用 read_draft path="README.md" 查看）` : r;
  return `【README.md —— 项目的生成说明（用户需求、风格约定、页面规划），修改前请先阅读】\n${shown || '（无）'}`;
}

const SHARED_CSS_INLINE = 40_000;

export interface TemplateBrief {
  name: string;
  style: string;
  purpose: string;
  audience?: string;
  colors?: string;
  pageCount?: number;
  notes?: string;
}

export function buildTemplatePrompt(doc: DeckDoc, brief: TemplateBrief, assets: AssetRef[]): ChatMessage[] {
  const plan = planImages(assets, CREATE_BUDGET);
  const text = `请设计一套可复用的「路演材料模板」，以完整 HTML 文档形式输出。

【模板名称】${brief.name}
【设计风格】${brief.style || '由你决定，现代、专业'}
【计划用途】${brief.purpose || '通用商业路演'}
【目标受众】${brief.audience || '未指定'}
【配色偏好】${brief.colors || '由你根据风格决定'}
【其他要求】${brief.notes || '无'}

【模板要求】
- 模板是后续生成具体路演材料的“版式库”。每页 <section> 上添加 data-layout 属性标明版式类型（如 data-layout="cover"）。
- 样式系统要完整：用 CSS 变量定义主色、辅色、强调色、字体、圆角、间距，并为标题、正文、卡片、列表、图表、页脚页码等定义可复用的 class，便于后续材料复用。
- 每页右下角或页脚包含统一的页码/品牌区域。${
    hasReferences(assets)
      ? '\n- 用户上传了参考图片/参考 PPT：请仔细观察这些页面的视觉风格（配色、字体气质、版式结构、装饰元素、信息层级），让模板在整体风格上与之贴近，同时满足上面的技术规范；不要直接嵌入参考截图。'
      : ''
  }

${TEMPLATE_RULES(brief.pageCount || 10, hasReferences(assets))}

【可用素材】
${assetsBlock(assets, plan, true)}${toolsNote(assets, undefined, true)}`;
  return [
    { role: 'system', content: SYSTEM(doc) },
    { role: 'user', content: [{ type: 'text', text }, ...imageParts(assets, plan)] },
  ];
}

export interface DeckBrief {
  name: string;
  purpose?: string;
  audience?: string;
  content: string;
  pageCount?: number;
  notes?: string;
}

export function buildDeckPrompt(doc: DeckDoc, template: DeckDoc | null, brief: DeckBrief, assets: AssetRef[]): ChatMessage[] {
  const plan = planImages(assets, CREATE_BUDGET);
  const templateBlock = template
    ? `【所选模板】
以下是用户选择的模板 HTML。请严格沿用它的 <style> 样式系统（可原样复制全部 CSS 后按需少量扩展）、配色、字体、版式结构和页脚设计，根据内容选择合适的版式页并复制其结构来填充真实内容。模板中的示例文案必须全部替换为本次路演的真实内容。
\`\`\`html
${assembleHtml(template)}
\`\`\``
    : '【所选模板】无，请自行设计专业的风格。';
  const text = `请根据以下资料制作一份完整的路演材料，以完整 HTML 文档形式输出。

【材料名称】${brief.name}
【用途/场合】${brief.purpose || '未指定'}
【目标受众】${brief.audience || '未指定'}
【期望页数】${brief.pageCount ? `约 ${brief.pageCount} 页` : '根据内容决定（通常 8–15 页）'}
【需要呈现的内容】
${brief.content}
【其他要求】${brief.notes || '无'}

【支持材料】
${assetsBlock(assets, plan)}

${templateBlock}

【制作要求】
- 内容组织要有路演逻辑（如：痛点→方案→产品→市场→商业模式→竞争→团队→财务→融资计划），但以用户提供的内容为准，不要编造关键事实数据；缺少数据时用合理的定性表述或明显的占位提示。
- 每页一个核心观点，标题提炼结论；数据用 KPI 卡片或 SVG 图表可视化。
- ${PLAN_RULE(false)}
- ${SAME_KIND_RULE(false)}
- 用户提供的可嵌入图片素材应在合适的页面中使用。${
    hasReferences(assets)
      ? '\n- 用户上传了参考图片/参考 PPT 页面：请从中提取内容要点、数据和页面结构作为依据（例如沿用其章节顺序和关键信息），视觉样式仍以所选模板为准；不要直接嵌入这些参考截图。'
      : ''
  }${toolsNote(assets)}`;
  return [
    { role: 'system', content: SYSTEM(doc) },
    { role: 'user', content: [{ type: 'text', text }, ...imageParts(assets, plan)] },
  ];
}

export type EditScope = 'global' | 'page' | 'element';

export interface EditRequest {
  scope: EditScope;
  prompt: string;
  pageIndex?: number;
  pageHtml?: string;
  elements?: ElementInfo[];
  screenshot?: string;
  /** Files attached to this particular edit request (with image data). */
  attachments?: AssetRef[];
  /** Uploads the request names by number or file name (with image data). */
  mentioned?: AssetRef[];
  /** The model can ask the user (ask_user / extend_scope). */
  ask?: boolean;
  /** The request already asks for every similar occurrence ("全部", "统一"…). */
  explicitAll?: boolean;
  /** Whole-deck tool edits: edit_pages_in_parallel is offered. */
  parallel?: boolean;
}

export function buildEditPrompt(
  doc: DeckDoc,
  req: EditRequest,
  assets: AssetRef[],
  kind: 'template' | 'deck',
  mode: EditMode = 'rewrite',
): ChatMessage[] {
  const tools = mode === 'tools';
  const what = kind === 'template' ? '路演模板' : '路演材料';
  const parts: ContentPart[] = [];
  const attached = req.attachments ?? [];
  const mentioned = (req.mentioned ?? []).filter((m) => !attached.some((a) => a.id === m.id));
  const attachments = [...attached, ...mentioned];
  const plan = planImages(attachments, EDIT_BUDGET);
  const attachBlock = `${
    attached.length
      ? `\n\n【本次修改附带的参考文件】（用户随这次修改上传，请结合修改要求使用：可嵌入的图片可以用 <img> 放进页面；参考图和 PPT/PDF 页面截图用于借鉴风格、版式或内容，不要直接嵌入）\n${assetsBlock(attached, plan)}`
      : ''
  }${
    mentioned.length
      ? `\n\n【修改要求中提到的文件】（用户在修改要求中按编号或文件名提到了这些已上传的文件，请结合修改要求使用：可嵌入的图片可以用 <img> 放进页面；参考图和 PPT/PDF 页面截图用于借鉴风格、版式或内容，不要直接嵌入）\n${assetsBlock(mentioned, plan)}`
      : ''
  }`;
  let text: string;
  if (req.scope === 'global') {
    text = `下面是当前的${what}（共 ${doc.pages.length} 页）。用户要求对【整份材料】进行调整。

【修改要求】
${req.prompt}${attachBlock}

${readmeBlock(doc)}

${docBlock(doc, tools)}

【可用素材】
${assetsBlock(assets)}

${tools ? TOOL_GUIDE('global', req.ask, false, req.parallel) : `${REWRITE_FILES_GUIDE}${req.ask ? `\n${ASK_LINE}` : ''}`}${toolsNote([...assets, ...attachments], tools ? '修改完成后用一两句话说明。' : '最终回答按上面的格式输出文件。')}`;
  } else {
    const n = req.pageIndex! + 1;
    const target =
      req.scope === 'element' && req.elements?.length
        ? `【修改范围】第 ${n} 页中用户选中的 ${req.elements.length} 个元素（截图中以红色粗边框标出）：
${req.elements
  .map(
    (e, i) =>
      `元素${i + 1}: 第 ${n} 页的 <${e.tag}> 元素，data-eid="${e.eid}"${e.classes ? `，class="${e.classes}"` : ''}${
        e.text ? `，文字内容“${e.text}”` : ''
      }\n当前 HTML：\n${e.html}`,
  )
  .join('\n\n')}

请只修改上述选中元素（可修改其内容、样式、子元素，必要时可微调同页其他元素的布局以避免重叠或溢出），不要改动与本次要求无关的部分。`
        : `【修改范围】第 ${n} 页整页（页面 data-page-id="${doc.pages[req.pageIndex!].id}"）。只修改这一页。`;
    text = `下面是当前${what}（共 ${doc.pages.length} 页）的第 ${n} 页。

${target}

【修改要求】
${req.prompt}${attachBlock}

${readmeBlock(doc)}

【全局样式（${tools ? '共享，只读' : '只读参考，不要整体输出'}）】
${
      tools && doc.css.length > SHARED_CSS_INLINE
        ? `（样式文件较长，未全部附上：请用 find_css 查找需要的规则，或用 read_draft 读取 ${cssFiles(doc.css).map((f) => f.path).join('、')}）`
        : `\`\`\`css\n${doc.css}\n\`\`\``
    }

【第 ${n} 页当前 HTML（${nameFiles(doc.pages)[req.pageIndex!]?.file ?? ''}）】
\`\`\`html
${req.pageHtml}
\`\`\`

【可用素材】
${assetsBlock(assets)}

${
      tools
        ? `本次只能修改草稿第 ${n} 页${
            req.scope === 'element' && req.elements?.length ? `，选中元素的 data-eid：${req.elements.map((e) => e.eid).join('、')}（edit_elements 传 eids）` : ''
          }。\n${TOOL_GUIDE(req.scope, req.ask, req.explicitAll)}`
        : `【输出格式】
只输出修改后的第 ${n} 页 <section class="slide" ...> 完整元素（保留 data-page-id 与所有已有 data-eid）。如果用户明确要求把这一页拆分成多页，可以连续输出多个 <section>。如需新增 CSS 规则，可在 section 之前附加一个 <style> 块，其中只写新增规则，它会被追加到全局样式中；不要重复输出已有的全局样式。全部放在一个 \`\`\`html 代码块中。`
    }${toolsNote([...assets, ...attachments], tools ? '修改完成后用一两句话说明。' : '最终回答仍然只包含一个 ```html 代码块。')}`;
    if (req.screenshot) {
      parts.push({ type: 'text', text: `第 ${n} 页当前渲染截图${req.scope === 'element' ? '（红框为选中元素）' : ''}：` });
      parts.push({ type: 'image_url', image_url: { url: req.screenshot } });
    }
  }
  return [
    { role: 'system', content: SYSTEM(doc, req.scope === 'global' && !tools ? 'files' : mode) },
    { role: 'user', content: [{ type: 'text', text }, ...parts, ...imageParts(attachments, plan)] },
  ];
}

const REWRITE_FILES_GUIDE = `【输出格式】
只输出需要修改或新增的文件，每个文件完整输出并用 <file path="路径"> … </file> 包裹；没有改动的文件不要输出。
- 页面文件 pages/名称.html 只含一个 <section class="slide">，保留其中已有的 data-page-id 与 data-eid；新页面使用新的文件名
- 样式文件 styles/名称.css 只写 CSS；README.md 在需求、风格或页面规划变化时一并更新（修改记录由系统追加）
- 删除页面：输出 <delete path="pages/名称.html"/>
- 页面顺序有变化（新增、删除或调整顺序）时，输出 <order>按新顺序排列的全部页面文件路径，用逗号分隔</order>`;

/** All files of a document, as <file> blocks. */
export function filesText(doc: DeckDoc, opts: { readme?: boolean } = {}): string {
  const parts: string[] = [];
  if (opts.readme) parts.push(`<file path="${README}">\n${doc.readme ?? ''}\n</file>`);
  for (const f of cssFiles(doc.css)) parts.push(`<file path="${f.path}">\n${f.css}\n</file>`);
  for (const p of nameFiles(doc.pages)) parts.push(`<file path="${p.file}">\n${p.html}\n</file>`);
  return parts.join('\n\n');
}

function treeText(doc: DeckDoc): string {
  return fileTree(doc)
    .map((e) => (e.kind === 'page' ? `${e.path} — 第 ${e.page} 页，${e.chars} 字符：${e.title}` : `${e.path}（${e.chars} 字符）`))
    .join('\n');
}

function docBlock(doc: DeckDoc, tools: boolean): string {
  const size = doc.css.length + doc.pages.reduce((n, p) => n + p.html.length, 0);
  if (!tools || size <= INLINE_DOC_CHARS) return `【项目文件列表】\n${treeText(doc)}\n\n【当前全部文件】\n${filesText(doc)}`;
  const css =
    doc.css.length <= SHARED_CSS_INLINE ? `\n\n【样式文件】\n${cssFiles(doc.css).map((f) => `<file path="${f.path}">\n${f.css}\n</file>`).join('\n\n')}` : '';
  return `【项目文件列表】（材料较长，未附上全部源码：请用 read_draft、find_elements、find_css 查看需要修改的部分）\n${treeText(doc)}${css}`;
}

// ---- Staged generation: a plan (README + styles), then the pages a few at a time. ----

const PAGE_BUDGET: ImageBudget = { embed: 2, reference: 2, slides: 4 };
const CONTENT_INLINE = 16_000;
const TEMPLATE_LAYOUTS_CHARS = 30_000;

export interface PlannedPage {
  path: string;
  line: string;
}

function briefBlock(kind: 'template' | 'deck', brief: TemplateBrief | DeckBrief, contentLimit = Infinity): string {
  if (kind === 'template') {
    const b = brief as TemplateBrief;
    return `【模板名称】${b.name}
【设计风格】${b.style || '由你决定，现代、专业'}
【计划用途】${b.purpose || '通用商业路演'}
【目标受众】${b.audience || '未指定'}
【配色偏好】${b.colors || '由你根据风格决定'}
【期望版式数】约 ${b.pageCount || 10} 页
【其他要求】${b.notes || '无'}`;
  }
  const b = brief as DeckBrief;
  const content = b.content.length > contentLimit ? `${b.content.slice(0, contentLimit)}\n……（内容较长，此处只显示前 ${contentLimit} 字符；README 中已整理要点）` : b.content;
  return `【材料名称】${b.name}
【用途/场合】${b.purpose || '未指定'}
【目标受众】${b.audience || '未指定'}
【期望页数】${b.pageCount ? `约 ${b.pageCount} 页` : '根据内容决定（通常 8–15 页）'}
【需要呈现的内容】
${content}
【其他要求】${b.notes || '无'}`;
}

const README_SPEC = (kind: 'template' | 'deck') => `<file path="README.md"> —— 项目的「生成说明」。之后每一批页面和每一次修改都会先读它，请写清楚，控制在 4000 字以内：
# 名称
## 需求 —— ${
  kind === 'template'
    ? '模板的用途、受众、风格与配色要求（只写风格要求，不写任何具体项目的内容或数据）'
    : '用户的要求要点（用途、受众、核心信息、关键数据与事实、其他要求），忠实保留用户给出的事实和数字'
}
## 风格约定 —— 配色（CSS 变量名与色值）、字体、字号层级、间距与圆角、装饰元素、页脚与页码规范，以及主要 class 的用途（后续页面只能使用这些 class）${
  kind === 'deck' ? '；用到的 Logo 写明来源与地址（用户上传 / 模板 / find_logo，或「用文字名称」）' : ''
}${
  kind === 'deck'
    ? `
## 同类页面格式 —— 有结构相同、只是对象不同的一组页面（如方案一 / 二 / 三、改动 1 / 2 / 3）时，为每组写一份统一格式：适用的页面（写页面序号，如「第 4–6 页」，不要写文件路径）、版式与 data-layout、区块及顺序、每个区块写什么、标题格式、用到的 class；没有这类页面就写「无」`
    : ''
}
## 页面规划 —— ${
  kind === 'deck' ? '第一行写「共 N 页」和整条逻辑线（如「背景 → 问题 → 方案对比 → 结果 → 下一步」）；然后' : ''
}每页一行，格式：\`序号. pages/英文名.html ｜ data-layout 值 ｜ 页面标题 ｜ 内容要点\`（文件名用英文小写字母、数字和 -，不能重复）${
  kind === 'deck'
    ? '；内容要点先写这一页在逻辑线中的作用（回答的一个问题或得出的一个结论），再具体到这一页要放的信息和数据，后续分批生成页面时主要依据它；同类页面注明套用哪份统一格式。写完检查：任意两页不讲同一个或高度相关的问题，没有可有可无的页面'
    : '；内容要点写这一页提供的组件与占位内容（例如“KPI 卡片 ×4：XX%、X,XXX 万 + 说明占位”）'
}`;

function templateOutline(template: DeckDoc): string {
  return nameFiles(template.pages)
    .map((p, i) => `${i + 1}. ${p.file} ｜ data-layout=${p.html.match(/data-layout="([^"]+)"/)?.[1] ?? '（无）'} ｜ ${pageText(p).split('\n')[0]?.slice(0, 40) ?? ''}`)
    .join('\n');
}

/**
 * Step one of a generation: the README (requirements, style guide, page plan) and the style files.
 * With a template, its style files are copied by the system and only additions are written.
 */
export function buildPlanPrompt(
  doc: DeckDoc,
  kind: 'template' | 'deck',
  brief: TemplateBrief | DeckBrief,
  template: DeckDoc | null,
  assets: AssetRef[],
): ChatMessage[] {
  const plan = planImages(assets, CREATE_BUDGET);
  const what = kind === 'template' ? '可复用的「路演材料模板」' : '路演材料';
  const styleTask = template
    ? `【所选模板】
模板的样式文件已由系统复制到本项目，页面将直接使用其中的 class 与 CSS 变量；模板的 README 与版式页列表如下（各版式页的源码会在分批生成页面时提供）。
${template.readme ? `<模板 README>\n${template.readme.slice(0, 6000)}\n</模板 README>\n` : ''}<模板样式>
${joinCssFiles(cssFiles(template.css))}
</模板样式>
<模板版式页>
${templateOutline(template)}
</模板版式页>`
    : '';
  const requirements =
    kind === 'template'
      ? `【模板要求】
- 模板是后续生成具体路演材料的“版式库”，每页在 <section> 上用 data-layout 标明版式类型。
- 样式系统要完整：用 CSS 变量定义主色、辅色、强调色、字体、圆角、间距，并为标题、正文、卡片、列表、图表、页脚页码等定义可复用的 class。每页右下角或页脚有统一的页码/品牌区域。${
          hasReferences(assets)
            ? '\n- 用户上传了参考图片/参考 PPT：仔细观察其视觉风格（配色、字体气质、版式结构、装饰元素、信息层级），让模板整体风格与之贴近；不要直接嵌入参考截图。'
            : ''
        }

${TEMPLATE_RULES((brief as TemplateBrief).pageCount || 10, hasReferences(assets))}`
      : `【制作要求】
- 内容组织要有路演逻辑（如：痛点→方案→产品→市场→商业模式→竞争→团队→财务→融资计划），但以用户提供的内容为准，不要编造关键事实数据；缺少数据时用合理的定性表述或明显的占位提示。
- 每页一个核心观点，标题提炼结论；数据用 KPI 卡片或 SVG 图表可视化；用户提供的可嵌入图片素材应在合适的页面中使用。
- ${PLAN_RULE()}
- ${SAME_KIND_RULE()}${
          template ? '\n- 规划每页时从模板版式页中选择合适的版式（data-layout 与模板一致），视觉风格以模板为准。' : ''
        }${
          hasReferences(assets)
            ? `\n- 用户上传了参考图片/参考 PPT 页面：从中提取内容要点、数据和页面结构作为依据（例如沿用其章节顺序和关键信息）${template ? '，视觉样式仍以所选模板为准' : ''}；不要直接嵌入这些参考截图。`
            : ''
        }`;
  const output = template
    ? `${README_SPEC(kind)}
如模板样式不足以满足本次需要（例如需要新的图表或组件），再输出 <file path="styles/deck.css">，只写新增规则，不要重复模板已有的样式；不需要就不输出。`
    : `${README_SPEC(kind)}
<file path="styles/theme.css"> —— CSS 变量（配色、字体、圆角、间距）与基础排版
<file path="styles/components.css"> —— 版式与组件 class（标题、正文、卡片、列表、图表、页脚页码等）
如有需要可再拆分更多 styles/名称.css 文件。`;
  const text = `请为下面的需求制作一份${what}。项目由多个文件组成：README.md（生成说明）、styles/*.css（共享样式）和每页一个 pages/*.html。为了控制单次输出长度，分步完成：本次只输出 README.md 与样式文件，页面文件随后按 README 的页面规划分批生成。

${briefBlock(kind, brief)}

${requirements}

【可用素材】
${assetsBlock(assets, plan, kind === 'template')}

${styleTask}

【本次输出】
${output}
本次不要输出页面文件。${toolsNote(assets, '最终回答只输出上述文件。', kind === 'template')}`;
  return [
    { role: 'system', content: SYSTEM(doc, 'files') },
    { role: 'user', content: [{ type: 'text', text }, ...imageParts(assets, plan)] },
  ];
}

const TEMPLATE_PAGE_RULES = `【模板页面的内容规则】
- 所有文字、名称、数字、日期、图表数据都是占位符（「演示标题」「公司名称」「XX%」「¥X,XXX 万」「YYYY 年」「类别 A」「要点一：简要说明」），不要写任何具体项目的真实内容，也不要照抄参考资料中的文字或数据
- 图表用内联 SVG 画出示意形状，数值规整（如 40 / 65 / 80），标签用「类别 A」「系列 1」；表格用 <table> 加占位行；流程/时间线用步骤 + 箭头
- 图片位置用带说明文字的占位框（如「图片占位 16:9」），不要嵌入参考截图`;

/** Template pages most useful for this batch: the layouts it names first, within a size budget. */
function templateLayouts(template: DeckDoc, batch: PlannedPage[]): string {
  const pages = nameFiles(template.pages);
  const wanted = (p: (typeof pages)[number]) => {
    const layout = p.html.match(/data-layout="([^"]+)"/)?.[1];
    return !!layout && batch.some((b) => b.line.includes(layout));
  };
  const ordered = [...pages.filter(wanted), ...pages.filter((p) => !wanted(p))];
  const out: string[] = [];
  let left = TEMPLATE_LAYOUTS_CHARS;
  for (const p of ordered) {
    if (p.html.length > left && out.length) continue;
    out.push(`<file path="模板/${p.file}">\n${p.html}\n</file>`);
    left -= p.html.length;
    if (left <= 0) break;
  }
  return out.join('\n\n');
}

/**
 * Step two, repeated: a few page files at a time, with the README and the styles as the contract.
 * `others` are the pages other calls are writing at the same time.
 */
export function buildPagesPrompt(
  doc: DeckDoc,
  kind: 'template' | 'deck',
  brief: TemplateBrief | DeckBrief,
  template: DeckDoc | null,
  assets: AssetRef[],
  batch: PlannedPage[],
  plan: PlannedPage[],
  others: PlannedPage[] = [],
): ChatMessage[] {
  const images = planImages(assets, PAGE_BUDGET);
  const done = nameFiles(doc.pages);
  const what = kind === 'template' ? '路演模板' : '路演材料';
  const sample = done.at(-1);
  const first = plan.findIndex((p) => p.path === batch[0].path) + 1;
  const text = `你正在分批制作这份${what}的页面文件：共 ${plan.length} 页，本批是第 ${batch.length > 1 ? `${first}–${first + batch.length - 1}` : first} 页。README 与样式文件已经完成，页面必须遵守其中的风格约定，只使用已有的 class 与 CSS 变量。

${readmeBlock(doc)}

【样式文件（已完成）】
${cssFiles(doc.css)
  .map((f) => `<file path="${f.path}">\n${f.css}\n</file>`)
  .join('\n\n')}

${kind === 'deck' ? `【用户需求原文】\n${briefBlock(kind, brief, CONTENT_INLINE)}\n\n` : `${TEMPLATE_PAGE_RULES}\n\n`}${template ? `【模板版式页（照其结构排版，示例文案全部换成本次的真实内容）】\n${templateLayouts(template, batch)}\n\n` : ''}【可用素材】
${assetsBlock(assets, images, kind === 'template')}

【已完成的页面】
${done.length ? done.map((p, i) => `${i + 1}. ${p.file}：${pageText(p).split('\n')[0]?.slice(0, 40) ?? ''}`).join('\n') : first === 1 ? '（无，本批是第一批）' : '（暂无）'}
${sample ? `\n【风格参照：已完成的 ${sample.file}】\n${sample.html}\n` : ''}${
    others.length
      ? `\n【同时进行】第 ${others.map((p) => plan.indexOf(p) + 1).join('、')} 页正由其他批次同时制作，不要输出它们；各批只依据 README 与样式文件，所以本批页面要严格遵守风格约定，页脚页码按规划中的序号写。\n`
      : ''
  }
【本批任务】按 README 的页面规划输出下列 ${batch.length} 个页面文件：
${batch.map((b) => `- 第 ${plan.indexOf(b) + 1} 页：${b.line}`).join('\n')}
${
    kind === 'deck'
      ? '- 属于一组同类页面的，严格套用 README「同类页面格式」中这组的统一格式（版式、区块及顺序、标题写法、class 都相同，只换内容）；同组的其他页面可能由其他批次同时制作，不要自行改变格式\n- 每页只讲规划中写给它的内容，不要重复其他页面的内容\n- Logo 只用 README 中写明的地址或素材列表中的 Logo，不要自己画\n'
      : ''
  }
【输出格式】
- 每个文件用 <file path="pages/名称.html"> … </file> 包裹（路径与上面一致），内容是一个 <section class="slide" data-layout="…">，页面中不要写 <style>
- 现有 class 确实无法满足时，可再输出一个 <file path="${ADDITIONS_CSS}">，只写新增规则（会追加到该文件末尾）
- 按顺序输出本批页面，不要输出本批以外的页面，也不要输出 README${toolsNote(assets, '最终回答只输出本批文件。', kind === 'template')}`;
  return [
    { role: 'system', content: SYSTEM(doc, 'files') },
    { role: 'user', content: [{ type: 'text', text }, ...imageParts(assets, images)] },
  ];
}

export interface GroupTask {
  /** The user's request for the whole edit. */
  request: string;
  /** What the coordinating model asks of this group. */
  instructions: string;
  /** This group's page files, in deck order. */
  files: string[];
  /** Pages the other groups are changing at the same time. */
  others: string[];
  group: number;
  groups: number;
}

/**
 * One group of a whole-deck edit that the editing model split up (edit_pages_in_parallel): the
 * README and styles as the contract, this group's pages in full, and only these pages to change.
 */
export function buildGroupEditPrompt(doc: DeckDoc, kind: 'template' | 'deck', task: GroupTask, assets: AssetRef[]): ChatMessage[] {
  const what = kind === 'template' ? '路演模板' : '路演材料';
  const pages = nameFiles(doc.pages);
  const mine = new Set(task.files);
  const others = new Set(task.others);
  const list = pages
    .map((p, i) => `${i + 1}. ${p.file}${mine.has(p.file!) ? '［本组］' : others.has(p.file!) ? '［其他组同时修改］' : ''}：${pageText(p).split('\n')[0]?.slice(0, 40) ?? ''}`)
    .join('\n');
  const css =
    doc.css.length > SHARED_CSS_INLINE
      ? `（样式文件较长，这里只列出文件名：${cssFiles(doc.css).map((f) => f.path).join('、')}；页面只使用 README 风格约定中的 class 与 CSS 变量）`
      : cssFiles(doc.css)
          .map((f) => `<file path="${f.path}">\n${f.css}\n</file>`)
          .join('\n\n');
  const text = `【并行子任务】这份${what}（共 ${doc.pages.length} 页）的整份修改被拆成 ${task.groups} 组页面，由多个子任务同时完成；你负责第 ${task.group} 组，只修改本组页面。其他页面由其他子任务或负责整体的模型处理，共享样式与 README 也由它负责。

【修改要求】
${task.request}

【本组任务】
${task.instructions}${
    kind === 'deck'
      ? '\n（本组页面属于一组同类页面时，按 README「同类页面格式」中的统一格式写，与同组其他页面保持一致；不要写与其他页面内容重叠的内容；Logo 只用已有的 Logo 素材，不要自己画）'
      : ''
  }

${readmeBlock(doc)}

【样式文件（共享，只读）】
${css}

【全部页面】
${list}

【本组页面当前内容】
${pages
  .filter((p) => mine.has(p.file!))
  .map((p) => `<file path="${p.file}">\n${p.html}\n</file>`)
  .join('\n\n')}

【可用素材】
${assetsBlock(assets)}

【输出格式】
- 输出本组中需要修改的页面文件，每个完整输出并用 <file path="pages/…"> … </file> 包裹，路径不变；内容是一个 <section class="slide">，原样保留已有的 data-page-id 与 data-eid；不需要修改的页面不要输出
- 本组需要新增页面时，用新的文件名输出 pages/名称.html，会依次插在本组最后一页之后
- 共享样式只读；本组确实需要新规则时输出 <file path="${ADDITIONS_CSS}">，只写新增规则（会追加到该文件末尾），不要改写已有规则
- 不要输出 README.md、styles/ 下的其他文件或其他组的页面；页面中不要写 <style> 与 <script>${toolsNote(assets, '最终回答只输出本组文件。', kind === 'template')}`;
  return [
    { role: 'system', content: SYSTEM(doc, 'files') },
    { role: 'user', content: text },
  ];
}

/** The conversation the self-check starts from after a staged generation (no need for every prompt). */
export function buildReviewContext(doc: DeckDoc, kind: 'template' | 'deck'): ChatMessage[] {
  return [
    { role: 'system', content: SYSTEM(doc, 'tools') },
    {
      role: 'user',
      content: `已按下面的 README 分批生成了这份${kind === 'template' ? '路演模板' : '路演材料'}的全部页面，接下来进行交付前自检。\n\n${readmeBlock(doc)}\n\n【项目文件列表】\n${treeText(doc)}`,
    },
  ];
}
