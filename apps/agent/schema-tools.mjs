// 接口规范目录与原始子树读取；纯函数不依赖服务程序变量，供工具和隔离回放复用。
export function outlineSchema(schema, rootPath = []) {
  function visit(value, schemaPath) {
    if (value === undefined) return { schemaPath, state: 'not_declared' };
    if (typeof value === 'boolean') return { schemaPath, booleanSchema: value };
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('所选位置不是 Schema 对象。');
    const result = { schemaPath, keywords: Object.keys(value) };
    for (const key of ['type', 'title', 'description', 'nullable', 'enum', 'const', 'required', 'discriminator']) {
      if (Object.hasOwn(value, key)) result[key] = value[key];
    }
    if (value.properties) result.fields = Object.keys(value.properties).map(name=>({
      name, schemaPath:[...schemaPath,'properties',name]
    }));
    for (const key of ['oneOf', 'anyOf', 'allOf', 'prefixItems']) {
      if (Array.isArray(value[key])) result[key] = value[key].map((child, index) => visit(child, [...schemaPath, key, index]));
    }
    for (const key of ['items', 'additionalProperties']) {
      if (Object.hasOwn(value, key)) result[key] = Array.isArray(value[key])
        ? value[key].map((child, index) => visit(child, [...schemaPath, key, index]))
        : visit(value[key], [...schemaPath, key]);
    }
    return result;
  }
  return visit(schema, rootPath);
}

export function selectSchema(schema, schemaPath) {
  if (!Array.isArray(schemaPath) || schemaPath.some(key =>
    typeof key !== 'string' && !(Number.isSafeInteger(key) && key >= 0))) {
    throw new Error('schemaPath 须为字段名或非负整数组成的数组。');
  }
  // 保留成功走过的位置供发现层诊断；异常仍严格拒绝，不回退或自动选字段。
  const missing = reachedLength => {
    const error = new Error('结构路径不存在。');
    error.schemaPathFailure = {reachedLength};
    throw error;
  };
  let value = schema;
  for (let index = 0; index < schemaPath.length; index++) {
    const key = schemaPath[index];
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key) || value[key] === undefined) {
      missing(index);
    }
    value = value[key];
  }
  if (value === undefined) missing(0);
  return value;
}
