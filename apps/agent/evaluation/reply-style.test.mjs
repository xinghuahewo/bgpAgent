import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bodyChars, internalCodes, replyStyle } from './reply-style.mjs';

// 正反例取自 2026-10-14 答复写法调整前后的真实回答。
test('内部编码：字段名、英文状态、版本串、接口与文件路径、工具名均计入', () => {
  assert.deepEqual(
    internalCodes('比较通告总量增长率。', '两窗比较入口判定为 `not_comparable`，原因 `window_duration_mismatch`，差值为 null。'),
    ['not_comparable', 'window_duration_mismatch', 'null'],
  );
  assert.deepEqual(internalCodes('', '同版交付 delivery_78cd01b80a26bdbdf7ec506fc756e8652e128401de2174fa1a94e0c9e0bbc1a0。'), [
    'delivery_78cd01b80a26bdbdf7ec506fc756e8652e128401de2174fa1a94e0c9e0bbc1a0',
  ]);
  assert.deepEqual(internalCodes('', '快照版本 3c53b18d…，等级 high，状态 ongoing。'), ['3c53b18d', 'high', 'ongoing']);
  assert.deepEqual(internalCodes('', '读取 /api/v1/features/countries/overview 后用 readResult 取回，详见 report.md。'), [
    '/api/v1/features/countries/overview',
    'report.md',
    'readResult',
  ]);
});

test('内部编码：业务名称、对象与引用不计，用户问到的编码可以原样回答', () => {
  const answer =
    'RRC25 在北京时间 08:15—08:30 记录到 AS64500 的 IPv4 /24 覆盖块 106 个，前缀 198.18.1.0/24，路径 AS_PATH 有序；采集器 synthetic-collector [来源:Sca6b60e7ddf94dc2]。';
  assert.deepEqual(internalCodes('', answer), []);
  assert.deepEqual(internalCodes('partial_window 是什么意思？', '`partial_window` 表示交付只覆盖请求窗的一部分。'), []);
});

test('篇幅：去掉引用、Markdown 符号和宿主补的口径附注', () => {
  assert.equal(bodyChars('**多了 90 条** [来源:S1234567890abcdef]\n\n| 窗口 | 通告 |\n| --- | --- |\n| 8—9 点 | 60 |'), 15);
  assert.equal(bodyChars('多了 90 条。\n\n**本轮比较指标口径**\n- 通告：已接受宣告路由元素'), 6);
});

test('主动免责：用户没问断网、影响、原因或限制时才计', () => {
  const answer = '检测到中断也不等同确认真实断网或用户受影响。';
  assert.equal(replyStyle('测试甲区有哪些 AS 中断？', answer).unaskedDisclaimer, true);
  assert.equal(replyStyle('这些中断说明全国断网了吗？', answer).unaskedDisclaimer, false);
  assert.equal(replyStyle('给刚才的报告加一段限制说明。', '窗口内的读数不代表用户侧影响。').unaskedDisclaimer, false);
  assert.equal(replyStyle('测试甲区有哪些 AS 中断？', 'RRC25 记录到 3 个 AS 中断。').unaskedDisclaimer, false);
});
