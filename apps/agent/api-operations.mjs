// 从本次选定的 OpenAPI 派生调用入口；不维护第二份路径、参数或业务语义表。
export function collectOperations(spec) {
  const operations = {};
  for (const [path, item] of Object.entries(spec.paths)) {
    const operation = item.get;
    if (!operation) continue;
    const id = operation.operationId ?? `GET ${path}`;
    if (typeof id !== 'string' || !id || Object.hasOwn(operations, id)) throw new Error('GET 操作标识须非空且唯一。');
    const parameters = new Map();
    for (const parameter of [...(item.parameters ?? []), ...(operation.parameters ?? [])]) {
      parameters.set(`${parameter.in}:${parameter.name}`, parameter);
    }
    const values = [...parameters.values()];
    // 当前调用器只接受独立的标量路径／查询参数；不猜测其他 OpenAPI 序列化方式。
    const callable = values.every(p => ['path', 'query'].includes(p.in)) &&
      new Set(values.map(p => p.name)).size === values.length;
    Object.defineProperty(operations, id, {enumerable:true, value:{
      operationId:id, method:'GET', path, summary:operation.summary, description:operation.description,
      deprecated:operation.deprecated, parameters:values, callable
    }});
  }
  return operations;
}

// 在服务程序映射后继续走原 request 策略；参数检查仅覆盖标量结构，能否用于计算由业务说明决定。
export function requestForOperation(operation, params = {}) {
  const invalid = message => { const error = new Error(message); error.kind = 'input'; throw error; };
  if (!operation?.callable) invalid("此调用方式不支持该操作的参数结构，请用原始 request 并按接口规范传参。");
  if (!params || typeof params !== 'object' || Array.isArray(params)) invalid('操作参数须为对象。');
  const scalar = value => ['string', 'number', 'boolean'].includes(typeof value) &&
    (typeof value !== 'number' || Number.isFinite(value));
  const conforms = (value, schema) => {
    if (schema === false) return false;
    if (!schema || schema === true) return true;
    if (schema.allOf && !schema.allOf.every(s => conforms(value, s))) return false;
    if (schema.anyOf && !schema.anyOf.some(s => conforms(value, s))) return false;
    if (schema.oneOf && schema.oneOf.filter(s => conforms(value, s)).length !== 1) return false;
    if (Object.hasOwn(schema, 'const') && value !== schema.const) return false;
    if (schema.enum && !schema.enum.includes(value)) return false;
    if (schema.type) {
      const types = Array.isArray(schema.type) ? schema.type : [schema.type];
      if (!types.some(type => type === 'integer' ? Number.isInteger(value) : typeof value === type)) return false;
    }
    if (typeof value === 'number') {
      if (schema.minimum !== undefined && value < schema.minimum) return false;
      if (schema.maximum !== undefined && value > schema.maximum) return false;
    }
    if (typeof value === 'string') {
      const length = [...value].length;
      if (schema.minLength !== undefined && length < schema.minLength) return false;
      if (schema.maxLength !== undefined && length > schema.maxLength) return false;
      if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) return false;
    }
    return true;
  };
  for (const key of Object.keys(params)) {
    if (!operation.parameters.some(p => p.name === key)) invalid(`操作 ${operation.operationId} 没有参数 ${key}。`);
  }
  let path = operation.path;
  const query = {};
  for (const parameter of operation.parameters) {
    const {name, schema} = parameter;
    if (!Object.hasOwn(params, name) || params[name] === undefined) {
      if (parameter.required || parameter.in === 'path') invalid(`操作 ${operation.operationId} 缺少参数 ${name}。`);
      continue;
    }
    const value = params[name];
    if (!scalar(value) || !conforms(value, schema)) invalid(`操作 ${operation.operationId} 的参数 ${name} 不符合声明的标量类型或取值约束。`);
    if (parameter.in === 'path') path = path.split(`{${name}}`).join(encodeURIComponent(String(value)));
    else Object.defineProperty(query, name, {enumerable:true, value});
  }
  return {method:'GET', path, query};
}

// 从同一版规范返回接口说明；选择结果只包含操作标识和结构位置，不接受改写响应的代码。
export function createApiDiscovery(spec, operations, outline, select, sourceSpec = spec) {
  const get = id => {
    if (typeof id !== 'string' || !Object.hasOwn(operations, id)) throw new Error(`操作不存在：${String(id)}；请从 search 的操作目录选择。`);
    return operations[id];
  };
  const response = (operation, status = '200') => spec.paths[operation.path].get.responses?.[status];
  // 失败路径只给设有长度上限的预览；候选保持完整、可再次选择，绝不把截断路径当可用路径。
  const previewPath = path => {
    const segments = [];
    let size = 2;
    for (const part of path) {
      const length = JSON.stringify(part).length + 1;
      if (size + length > 1500) break;
      segments.push(part); size += length;
    }
    return {segments, omittedSegments:path.length-segments.length};
  };
  const selectResponse = (root, schemaPath, operation, status, selectionIndex) => {
    try { return select(root, schemaPath); }
    catch (error) {
      if (!error.schemaPathFailure) throw error;
      const reachedLength = error.schemaPathFailure.reachedLength;
      const reachedPath = schemaPath.slice(0, reachedLength);
      const at = root === undefined ? undefined : select(root, reachedPath);
      // 复用目录已有 fields 遍历；只传本层属性映射，不递归展开描述或其他分支。
      const availablePaths = [];
      let size = 2, availablePathsTruncated = false;
      const appendChildren = (node, prefix) => {
        if (!node || typeof node !== 'object') return;
        for (const {name} of outline({properties:node}).fields) {
          if (node[name] === undefined) continue;
          const key = Array.isArray(node) && /^(0|[1-9][0-9]*)$/.test(name) && Number.isSafeInteger(Number(name)) ? Number(name) : name;
          const path = [...prefix, key], length = JSON.stringify(path).length + 1;
          if (availablePaths.length >= 16 || size + length > 4000) { availablePathsTruncated = true; continue; }
          availablePaths.push(path); size += length;
        }
      };
      if (at && typeof at === 'object' && Object.hasOwn(at, 'properties')) appendChildren(at.properties, [...reachedPath, 'properties']);
      appendChildren(at, reachedPath);
      const diagnostic = {selectionIndex, operationId:operation.operationId.slice(0,128), status:status.slice(0,128),
        identityTruncated:operation.operationId.length>128 || status.length>128,
        requestedPath:previewPath(schemaPath), reachedPath:previewPath(reachedPath), failedAt:reachedLength,
        availablePaths, availablePathsTruncated};
      throw new Error('结构路径不存在；selectionIndex 从 0 起。availablePaths 是当前同版结构中的可选路径，均相对响应 Schema 根；未自动选择。路径过长时仅显示前缀，省略段数见 omittedSegments。\n'+JSON.stringify(diagnostic));
    }
  };
  // 保留原始引用及其传递依赖，避免把同一类型在多个字段中反复展开。
  const contract = schema => {
    const references = {};
    const visit = value => {
      if (!value || typeof value !== 'object') return;
      if (Object.hasOwn(value, '$ref') && !Object.hasOwn(references, value.$ref)) {
        const ref = value.$ref;
        if (typeof ref !== 'string' || !ref.startsWith('#/')) throw new Error("接口规范只支持文件内引用。");
        let target = sourceSpec;
        for (const part of decodeURIComponent(ref.slice(2)).split('/')) {
          const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
          if (!target || typeof target !== 'object' || !Object.hasOwn(target, key)) throw new Error(`接口规范引用不存在：${ref}`);
          target = target[key];
        }
        references[ref] = target;
        visit(target);
      }
      for (const child of Object.values(value)) visit(child);
    };
    visit(schema);
    return {schema, references};
  };
  return Object.freeze({
    list: () => Object.values(operations).map(({operationId, path, summary, deprecated, callable}) =>
      ({operationId, path, summary, deprecated, callable})),
    describe: ids => {
      const selected = (Array.isArray(ids) ? ids : [ids]).map(value => {
        const selection = typeof value === 'string' ? {operationId:value} : value;
        if (!selection || typeof selection !== 'object' || Array.isArray(selection) ||
            Object.keys(selection).some(key => !['operationId','schemaPath','status'].includes(key)) ||
            (selection.status !== undefined && (typeof selection.status !== 'string' || !selection.status.trim())) ||
            (selection.schemaPath !== undefined && (!Array.isArray(selection.schemaPath) ||
              selection.schemaPath.some(key => typeof key !== 'string' && !(Number.isSafeInteger(key) && key >= 0))))) {
          throw new Error('接口选择须包含 operationId，可选 schemaPath 与 status。');
        }
        return {...selection, operation:get(selection.operationId), status:selection.status ?? '200'};
      });
      const results = selected.map(({operation, status, schemaPath}, selectionIndex) => {
        const returned = response(operation, status), root = returned?.content?.['application/json']?.schema;
        const schema = schemaPath === undefined ? root : selectResponse(root, schemaPath, operation, status, selectionIndex);
        return {...operation, call:operation.callable ? `domeye.api[${JSON.stringify(operation.operationId)}](params)` : null,
          responseStatus:status, ...(schemaPath === undefined ? {} : {schemaPath}),
          responseDescription:returned?.description, responseState:schema === undefined ? 'not_declared' : 'outline',
          responseStructure:schema === undefined || typeof schema === 'boolean' ||
            (schema && typeof schema === 'object' && !Array.isArray(schema))
            ? outline(schema, schemaPath ?? [])
            : {schemaPath, valueType:Array.isArray(schema)?'array':typeof schema,
              ...(typeof schema?.length === 'number' ? {length:schema.length} : {})}};
      });
      for (let index = 0; index < selected.length; index++) {
        if (results[index].responseState === 'not_declared') continue;
        const {operation, status, schemaPath} = selected[index];
        const {responseStructure, ...base} = results[index];
        const root = response(operation, status)?.content?.['application/json']?.schema;
        const complete = schemaPath === undefined
          ? {...base, responseState:'complete', responseContract:contract(
            sourceSpec.paths?.[operation.path]?.get?.responses?.[status]?.content?.['application/json']?.schema ?? root)}
          : {...base, responseState:'selected', schema:select(root, schemaPath)};
        const candidate = results.map((value, i) => i === index ? complete : value);
        // 与现有工具输出使用同一字符门槛；超出预算时明确保留目录供收窄。
        if (JSON.stringify(candidate).length <= 24000) results[index] = complete;
      }
      if (JSON.stringify(results).length > 24000) {
        throw new Error('所选接口的结构目录超过 24000 字符；请减少选择数量或指定更具体的 schemaPath。');
      }
      return results;
    },
    schema: (id, schemaPath = [], status = '200') =>
      select(response(get(id), status)?.content?.['application/json']?.schema, schemaPath)
  });
}
