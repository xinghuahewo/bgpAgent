// 中文伪代码：从候选自身构造一个空会话，读取真正用于启动的提示词、工具和模型绑定。
// 不提问、不使用待验结果推导期望；文档暖机替换为空实现，任何网络尝试都令推导失败。
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
export const RUNTIME_IDENTITY_FIELDS = Object.freeze([
  'provider',
  'model',
  'thinking_level',
  'system_prompt_sha256',
  'api_spec_sha256',
  'pi',
  'tools_sha256',
]);
const require = (condition, message) => {
  if (!condition) throw new Error(message);
};

function validateOptions({ root, models, datasetId, reportEnabled }) {
  require(typeof root === 'string' && root.trim(), '须指定当前候选根目录');
  require(models &&
    typeof models === 'object' &&
    !Array.isArray(models) &&
    Object.keys(models).length > 0, '须提供受信任策略的固定模型');
  for (const [id, config] of Object.entries(models)) {
    require(id &&
      config &&
      typeof config.provider === 'string' &&
      config.provider, '固定模型缺少提供方');
    require(config.thinkingLevel === undefined ||
      ['low', 'high'].includes(config.thinkingLevel), '固定模型推理档位须为 low 或 high');
  }
  require(typeof datasetId === 'string' && datasetId, '须指定评测数据合同');
  require(typeof reportEnabled === 'boolean', '须明确评测是否启用报告工具');
}

/**
 * models 必须来自受信任策略，不能来自 trace.identity；不读取真实模型配置或凭据。
 * root 是包含 apps/query 与 skills 的候选根目录，须已安装候选锁定的运行依赖。
 * 当前固定题库使用 unified 且启用报告；这些设置须与 run-case 的启动方式一致。
 */
export async function deriveRuntimeIdentities({
  root,
  models,
  datasetId = 'unified',
  reportEnabled = true,
}) {
  validateOptions({ root, models, datasetId, reportEnabled });
  // 只传递固定配置；不把策略之外的 apiKey、baseUrl、环境凭据传给探针。
  const input = {
    root: resolve(root),
    datasetId,
    reportEnabled,
    models: Object.fromEntries(
      Object.entries(models).map(([id, { provider, thinkingLevel }]) => [
        id,
        { provider, thinkingLevel },
      ]),
    ),
  };
  const output = await new Promise((done, reject) => {
    const child = execFile(
      process.execPath,
      [
        '--experimental-test-module-mocks',
        '--no-warnings',
        fileURLToPath(import.meta.url),
        '--probe',
      ],
      {
        cwd: input.root,
        encoding: 'utf8',
        timeout: 30000,
        maxBuffer: 256 * 1024,
        // 保留系统临时目录；不继承 NODE_OPTIONS、模型密钥、QMD 或生产目录设置。
        env: {
          PATH: process.env.PATH,
          LANG: 'C.UTF-8',
          ...Object.fromEntries(['TMPDIR', 'TMP', 'TEMP']
            .filter(key => process.env[key] !== undefined)
            .map(key => [key, process.env[key]])),
        },
      },
      (error, stdout, stderr) => {
        if (error)
          reject(new Error(`无法从当前候选推导运行身份：${stderr.trim() || error.message}`));
        else done(stdout);
      },
    );
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  });
  const identities = JSON.parse(output);
  for (const [id, identity] of Object.entries(identities)) {
    require(Object.hasOwn(models, id) &&
      identity.model === id &&
      identity.provider === models[id].provider, '候选构造的模型与固定策略不符');
    require(RUNTIME_IDENTITY_FIELDS.every(
      (field) => typeof identity[field] === 'string' && identity[field],
    ), '候选运行身份不完整');
    for (const field of ['system_prompt_sha256', 'api_spec_sha256', 'tools_sha256'])
      require(/^[a-f0-9]{64}$/.test(identity[field]), `候选运行摘要无效：${field}`);
  }
  require(Object.keys(identities).length ===
    Object.keys(models).length, '候选运行身份缺少固定模型');
  return identities;
}

// 只比较定义好的身份字段；额外诊断字段不放宽任何一个必需字段。
export function runtimeIdentityMismatches(actual, expected) {
  return RUNTIME_IDENTITY_FIELDS.filter(
    (field) =>
      typeof expected?.[field] !== 'string' ||
      !expected[field] ||
      actual?.[field] !== expected[field],
  );
}

async function probe(input) {
  validateOptions(input);
  let networkAttempts = 0;
  const denyNetwork = () => {
    networkAttempts++;
    throw new Error('身份推导禁止任何网络请求');
  };
  globalThis.fetch = denyNetwork;
  const [{ default: http }, { default: https }, { default: net }, { default: tls }, { mock }] =
    await Promise.all([
      import('node:http'),
      import('node:https'),
      import('node:net'),
      import('node:tls'),
      import('node:test'),
    ]);
  http.request =
    http.get =
    https.request =
    https.get =
    net.connect =
    net.createConnection =
    tls.connect =
      denyNetwork;
  net.Socket.prototype.connect = denyNetwork;
  syncBuiltinESMExports();
  const app = pathToFileURL(join(input.root, 'apps/query/'));
  // createTools 的说明与参数仍由候选生成；只替换有暖机副作用的检索后端。
  mock.module(new URL('docs.mjs', app).href, {
    namedExports: {
      createDocs: async () => ({
        warmup: async () => {},
        close: async () => {},
        search: async () => {
          throw new Error('身份推导不允许检索文档');
        },
        get: async () => {
          throw new Error('身份推导不允许读取业务文档');
        },
      }),
    },
  });
  const { createDomeyeAgent } = await import(new URL('agent.mjs', app));
  const { modelRegistry, selectModel } = await import(new URL('models.mjs', app));
  const historyDir = await mkdtemp(join(tmpdir(), 'domeye-runtime-identity-'));
  const identities = {};
  try {
    for (const [model, { provider, thinkingLevel }] of Object.entries(input.models)) {
      const modelConfig = selectModel(
        modelRegistry({ provider, model, thinkingLevel, apiKey: 'local-identity-probe-only' }),
      );
      let agent;
      try {
        agent = await createDomeyeAgent({
          modelConfig,
          datasetId: input.datasetId,
          apiBaseUrl: 'http://127.0.0.1:1',
          historyDir,
          sdk: { longContext: true, skillCommands: true },
          reportService: input.reportEnabled
            ? new Proxy(
                {},
                {
                  get() {
                    throw new Error('身份推导不允许调用报告服务');
                  },
                },
              )
            : undefined,
        });
        const history = JSON.parse(await readFile(join(historyDir, `${agent.id}.json`), 'utf8'));
        const entries = (await readFile(agent.sdk.sessionFile, 'utf8'))
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        const saved = entries.findLast(
          (entry) => entry.type === 'custom' && entry.customType === 'domeye_binding',
        )?.data;
        const binding = saved?.identity;
        require(binding &&
          saved.sha256 === sha256(JSON.stringify(binding)), '候选 SDK 启动绑定缺失或不完整');
        require(history.turns?.length === 0 && agent.turns.length === 0, '身份推导不应执行问答');
        const comparisons = {
          systemPrompt: history.agent_instructions === binding.systemPrompt,
          apiSpec: history.api_spec_sha256 === binding.apiSpecHash,
          provider: history.provider === binding.provider,
          model: history.model === binding.model,
          pi: history.pi === binding.pi,
          thinkingLevel: history.model_options?.thinking_level === binding.thinkingLevel,
        };
        const mismatches = Object.keys(comparisons).filter((key) => !comparisons[key]);
        require(mismatches.length ===
          0, `候选业务记录与 SDK 的启动身份不一致：${mismatches.join('、')}`);
        identities[model] = {
          provider: binding.provider,
          model: binding.model,
          thinking_level: binding.thinkingLevel,
          system_prompt_sha256: sha256(binding.systemPrompt),
          api_spec_sha256: binding.apiSpecHash,
          pi: history.pi,
          // SDK 会重建工具显示定义；trace 哈希对应传入 SDK 前的原始 toolBindings。
          tools_sha256: sha256(JSON.stringify(binding.tools)),
        };
      } finally {
        await agent?.close();
      }
    }
    require(networkAttempts === 0, '身份推导期间尝试了网络请求，不能用不完整构造生成预期');
    return identities;
  } finally {
    await rm(historyDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    require(process.argv.length === 3 && process.argv[2] === '--probe', '该入口只用于离线身份探针');
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    process.stdout.write(JSON.stringify(await probe(JSON.parse(raw))));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
