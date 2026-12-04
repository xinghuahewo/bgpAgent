import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// 问数运行时测试自动发现；独立评测包由 make query-eval 检查，CI 分别执行这两个入口。
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const tests = [];
function discover(directory) {
  for (const entry of readdirSync(directory, { withFileTypes:true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.') || existsSync(join(path, 'package.json'))) continue;
      discover(path);
    } else if (entry.isFile() && entry.name.endsWith('.test.mjs')) tests.push(path);
  }
}
discover(root);
// 既有冻结响应回归仅依赖问数运行时，保留在日常测试中。
tests.push(join(root, 'evaluation/fixture-response.test.mjs'));
const result = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--test', '--test-concurrency=2', ...tests.sort()],
  { cwd:root, stdio:'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
