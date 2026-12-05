import test from 'node:test';
import assert from 'node:assert/strict';

import { cleanAgyUserPrompt } from '../src/agyReader.mjs';
import { cleanCodexUserText } from '../src/codexReader.mjs';
import { renderMarkdown } from '../src/ui/markdown.js';

test('transcript cleaners remove system/guardian noise and format Codex question replies', () => {
  assert.equal(cleanAgyUserPrompt('The following is a <SYSTEM_MESSAGE>\n[Message] task done\n</SYSTEM_MESSAGE>'), '');
  assert.equal(
    cleanAgyUserPrompt('<USER_REQUEST>\n帮我检查论文\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>'),
    '帮我检查论文'
  );

  assert.equal(
    cleanCodexUserText('The following is the Codex agent history added since your last approval assessment.\n>>> TRANSCRIPT DELTA START'),
    ''
  );

  const qa = cleanCodexUserText(
    '<send_user_message_question_reply>\n[{"question":"是否继续推导？","answer":"先暂停"}]\n</send_user_message_question_reply>'
  );
  assert.match(qa, /问题：是否继续推导？/);
  assert.match(qa, /先暂停/);
  assert.ok(!qa.includes('send_user_message_question_reply'));
});

test('markdown renderer formats prose, file pills, tables, and escapes raw HTML safely', () => {
  const html = renderMarkdown(
    '### 总结\n\n已更新 **核心模块** 并生成 [report.pdf](file:///D:/projects/demo-app/report.pdf) 与 <script>alert(1)</script>。\n\n| A | B |\n| --- | --- |\n| 1 | 2 |'
  );
  assert.match(html, /<h3 class="md-h md-h3">总结<\/h3>/);
  assert.match(html, /<strong>核心模块<\/strong>/);
  assert.match(html, /md-file-pill/);
  assert.ok(!html.includes('file:///D:/projects/demo-app/report.pdf<'));
  assert.ok(!html.includes('<script>'));
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /<table class="md-table">/);
});

test('markdown renderer renders inline and display LaTeX math with KaTeX while preserving code, currency, and XSS safety', () => {
  const md = [
    'Codex 行内公式：\\((1/2)e^{-\\lambda t}\\)，粗体内 **\\(c_0=0.90\\)**，关系 \\(\\mathbb{R}^n\\subseteq\\mathbb{C}^n\\)。',
    '',
    'AGY 行内公式：$F_i=c_i\\sum_jW_{ij}\\tanh(x_j)$ 与 $\\operatorname{sign}(x_i)F_i$，价格从 $5 到 $10（以及 \\$100）和 `$HOME` 不应误渲染。',
    '',
    '$$',
    'M_0 = V_0 f_{\\mathcal{I}}(W_0)',
    '$$',
    '',
    '\\[',
    '\\frac{dx}{dt} = y',
    '\\]',
    '',
    '| 指标 | \\(c_0=0.90\\) | 范数 $|x|$ |',
    '| --- | --- | --- |',
    '| 能量 | $-42$ | $P(A \\mid B)$ |',
    '',
    '安全拦截：$\\href{javascript:alert(1)}{click}$',
  ].join('\n');

  const html = renderMarkdown(md);
  assert.match(html, /class="md-math-inline"/);
  assert.match(html, /class="md-math-block"/);
  assert.match(html, /class="katex"/);
  assert.match(html, /class="katex-display"/);
  assert.match(html, /<strong><span class="md-math-inline">/);
  // Currency & code spans must remain untouched
  assert.ok(html.includes('$5 到 $10'), 'Currency range should not trigger inline math');
  assert.ok(html.includes('（以及 $100）'), 'Escaped dollar should render as literal $');
  assert.match(html, /<code class="md-code">\$HOME<\/code>/);
  // Pipe inside inline math in table should not break columns
  assert.match(html, /<th>范数 <span class="md-math-inline">/);
  // KaTeX trust:false blocks \href links (never emits an <a> tag or href="javascript:...")
  assert.ok(!/<a\b/i.test(html), 'KaTeX trust:false must not emit <a> for \\href');
  assert.ok(!html.includes('href="javascript:'), 'KaTeX must block javascript: href attribute');
});

test('markdown renderer handles unclosed math blocks and degenerate block prefixes as plain text without hanging', () => {
  const cases = [
    '$$',
    '$$ x + 1',
    '$$\nx + 1\nnext line',
    '$$a + b$',
    '$$ $$',
    '$$x$$ trailing text',
    '\\[',
    '\\[ y + 2',
    '\\[\ny + 2\nnext line',
    '\\[ \\]',
    '\\[y\\] trailing text',
    '> $$ unclosed inside quote\n> still plain text',
    '#   \nnext paragraph',
    '--- not a rule',
    '$$ unclosed\n### Actual Heading\nAfter heading',
  ];

  for (const input of cases) {
    const html = renderMarkdown(input);
    assert.equal(typeof html, 'string');
    assert.ok(!html.includes('<p class="md-p"></p>'), `Should not emit empty paragraphs for: ${JSON.stringify(input)}`);
  }

  const unclosedDollar = renderMarkdown('$$ x + 1\nstill text');
  assert.match(unclosedDollar, /\$\$ x \+ 1/);
  assert.match(unclosedDollar, /still text/);
  assert.ok(!unclosedDollar.includes('md-math-block'));

  const unclosedBracket = renderMarkdown('\\[ y + 2\nstill text');
  assert.match(unclosedBracket, /\\\[ y \+ 2/);
  assert.match(unclosedBracket, /still text/);
  assert.ok(!unclosedBracket.includes('md-math-block'));

  const unclosedThenHeading = renderMarkdown('$$ unclosed\n### Real Heading');
  assert.match(unclosedThenHeading, /<p class="md-p">\$\$ unclosed<\/p>/);
  assert.match(unclosedThenHeading, /<h3 class="md-h md-h3">Real Heading<\/h3>/);
});

test('markdown renderer resists link ReDoS, code-in-link SLOT leaks, attribute breakout, NUL injection, and deep quotes', () => {
  // 1. Unbracketed link with spaces / title must complete in linear time (zero ReDoS)
  const t0 = Date.now();
  const spaced = renderMarkdown('See [report](E:/proj/abcdefghijklmnopqrstuvwxyz/Final Report.pdf) and [site](https://example.com/abcdefghijklmnopqrstuvwxyz/path "Title") ok');
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 200, `Link rendering took too long (${elapsedMs}ms)`);
  assert.match(spaced, /Final Report\.pdf/);
  assert.match(spaced, /href="https:\/\/example\.com\/abcdefghijklmnopqrstuvwxyz\/path"/);

  // 2. Inline code inside markdown link label must not leak SLOT tokens or break HTML attributes
  const codeLink = renderMarkdown('[`app.js`](/home/u/proj/app.js:12)');
  assert.match(codeLink, /<code class="md-code">app\.js<\/code>/);
  assert.ok(!codeLink.includes('SLOT'), `SLOT placeholder leaked into rendered link: ${codeLink}`);

  const xssTitleLink = renderMarkdown('[a `" onmouseover="alert(1)`](https://example.com/safe)');
  assert.ok(!xssTitleLink.includes('" onmouseover="'), `Attribute breakout detected: ${xssTitleLink}`);
  assert.ok(!xssTitleLink.includes('SLOT'));

  // 3. Raw NUL + SLOT token in user text must NOT expand an earlier inline code slot
  const nulInjection = renderMarkdown('`SECRET_CODE` and \u0000SLOT0\u0000');
  assert.equal((nulInjection.match(/SECRET_CODE/g) || []).length, 1);

  // 4. staticExport=true must emit non-interactive <span> on mentioned-file headers too
  const staticHeader = renderMarkdown('## SPEC.md: /home/alice/proj/SPEC.md', { staticExport: true });
  assert.ok(!staticHeader.includes('<button'), `staticExport must not emit <button>: ${staticHeader}`);
  assert.match(staticHeader, /<span class="md-link-pill md-file-pill"/);

  // 5. Deeply nested blockquotes must not stack-overflow
  const deepQuote = renderMarkdown('>'.repeat(5000) + ' safe text');
  assert.match(deepQuote, /safe text/);
});

test('transcript cleaners preserve multi-USER_REQUEST blocks and generic prose XML tags', () => {
  const multiReq = cleanAgyUserPrompt(
    '<USER_REQUEST>第一段需求</USER_REQUEST>\n<ADDITIONAL_METADATA>skip</ADDITIONAL_METADATA>\n<USER_REQUEST>第二段补充</USER_REQUEST>'
  );
  assert.match(multiReq, /第一段需求/);
  assert.match(multiReq, /第二段补充/);

  const mentionSystem = cleanAgyUserPrompt('我在文档里看到 The following is a <SYSTEM_MESSAGE> 这句话是什么意思？');
  assert.match(mentionSystem, /这句话是什么意思/);

  const arrInput = cleanAgyUserPrompt([{ type: 'text', text: '<USER_REQUEST>数组文本</USER_REQUEST>' }]);
  assert.equal(arrInput, '数组文本');

  const codexGeneric = cleanCodexUserText('请检查我的 <context>foo</context> 和 <skill>bar</skill> XML 组件');
  assert.match(codexGeneric, /<context>foo<\/context>/);
  assert.match(codexGeneric, /<skill>bar<\/skill>/);
});
