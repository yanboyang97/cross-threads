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
