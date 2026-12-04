// 中文伪代码：从 YAML 权威用例生成发布机可直接读取的合同，避免发布机安装评测依赖。
// node compile-cases.mjs；CI 的一致性测试拒绝漏生成或手改生成文件。
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { load } from 'js-yaml';
import { digest } from './acceptance.mjs';
export async function compileCases(sourcePath = new URL('./cases.yaml', import.meta.url)) {
  const source = await readFile(sourcePath, 'utf8');
  const cases = load(source);
  const ids = cases.map((item) => item.vars?.caseId);
  if (
    ids.length !== 48 ||
    new Set(ids).size !== 48 ||
    ids.some((id, index) => id !== `C${index + 1}`)
  )
    throw new Error('题库须按序且唯一包含 C1—C48');
  const exports = new Set([
    'completed',
    'facts',
    'vetoes',
    'citations',
    'applicability',
    'process',
  ]);
  for (const item of cases) {
    const spec = item.vars.spec;
    if (
      !Array.isArray(spec.turns) ||
      !spec.turns.length ||
      spec.turns.some((t) => !(typeof t === 'string' ? t : t?.question)?.trim())
    )
      throw new Error(item.vars.caseId + ' 缺少有效轮次');
    // 整答复核和局部事实检查分别绑定，避免配置漂移后恢复自动整答放行。
    const applicability = item.assert.filter(
      (a) => a.type === 'javascript' && a.value === 'file://graders.mjs:applicability',
    );
    if (
      spec.grading?.requiresSemanticReview !== true ||
      applicability.length !== 1 ||
      applicability[0].config?.reviewRequired !== true
    )
      throw new Error(item.vars.caseId + ' 必须配置唯一且强制的整答语义复核');
    if (['C20', 'C29', 'C46', 'C48'].includes(item.vars.caseId)) {
      const facts = item.assert.filter(
        (a) => a.type === 'javascript' && a.value === 'file://graders.mjs:facts',
      );
      if (
        facts.length !== 1 ||
        facts[0].config?.structuredCase !== item.vars.caseId ||
        facts[0].config?.reviewRequired !== false
      )
        throw new Error(item.vars.caseId + ' 必须先执行对应的结构化检查，不能提前转待审');
    }
    for (const assertion of item.assert)
      if (assertion.type === 'javascript' && !exports.has(assertion.value.split(':').at(-1)))
        throw new Error('未登记评分器 ' + assertion.value);
  }
  return {
    schema: 'domeye-eval-case-contract/v1',
    sourceSha256: digest(source),
    cases: Object.fromEntries(
      cases.map((item) => [item.vars.caseId, { vars: item.vars, assert: item.assert }]),
    ),
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await writeFile(
    new URL('./case-contract.json', import.meta.url),
    JSON.stringify(await compileCases(), null, 2) + '\n',
  );
