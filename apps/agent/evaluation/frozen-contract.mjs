// 中文伪代码：按锁定 OpenAPI 校验实际冻结响应，合同错误属于测试装置故障。
import Ajv2020 from 'ajv/dist/2020.js';
import { readFileSync } from 'node:fs';
import { matchOperation } from './world-response.mjs';
const document = JSON.parse(
  readFileSync(new URL('../../../contracts/openapi.json', import.meta.url)),
);
const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
const cache = new Map();
export function validateFrozenResponse(path, response) {
  const operation = matchOperation(path)?.get;
  let responseDefinition = operation?.responses?.[String(response.status)];
  if (responseDefinition?.$ref) {
    const reference = responseDefinition.$ref;
    if (!reference.startsWith('#/')) throw new Error('冻结合同仅支持本地响应引用');
    responseDefinition = reference.slice(2).split('/').reduce((value, key) =>
      value?.[key.replace(/~1/g, '/').replace(/~0/g, '~')], document);
    if (!responseDefinition) throw new Error('冻结合同响应引用不存在：' + reference);
  }
  const schema = responseDefinition?.content?.['application/json']?.schema;
  if (!schema) return { valid: response.status !== 200 || Boolean(operation), errors: [] };
  const key = operation.operationId + ':' + response.status;
  if (!cache.has(key))
    cache.set(
      key,
      ajv.compile({ $ref: '#/response', response: schema, components: document.components }),
    );
  const check = cache.get(key),
    valid = check(response.body);
  return { valid, errors: valid ? [] : structuredClone(check.errors) };
}
