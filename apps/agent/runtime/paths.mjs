// 只匹配接口规范中的完整路径；参数按单个 URL 段编码，不能改变请求主机或路由层级。
export function createPathInspector(paths) {
  const routes = paths.map(path => ({ path, parts: path.split('/').slice(1) }));
  return path => {
    // 同一处判断路径是否符合要求并保留拒绝原因；诊断不能扩大可接受路径集合。
    const reject = message => ({ template: null, message });
    if (typeof path !== 'string' || !path.startsWith('/') || /[\s?#{}\\]/u.test(path)) {
      return reject("path 须为完整相对路径，不能含未编码的空白、反斜杠、查询串、片段或未替换的占位符；请按接口规范构造路径，查询参数放入 query。");
    }
    const parts = path.split('/').slice(1);
    for (const part of parts) {
      let decoded;
      try { decoded = decodeURIComponent(part); }
      catch { return reject('路径段不是有效的百分号编码；请核对原始参数和编码，操作调用传原值，原始 request 的路径参数逐段编码一次。'); }
      if (!decoded || decoded === '.' || decoded === '..') return reject('路径段不能为空或点段（.、..）；请核对原始单段参数，编码不能使这些值成为有效标识。');
      if (/[/\\]/u.test(decoded)) return reject("路径段解码后含斜杠或反斜杠，不能作为单段标识；请按接口规范核对原始参数，重新编码不能修正此值。");
      if (/%/u.test(decoded)) return reject('路径段解码后仍含百分号，不接受重复编码或含百分号的单段值；请核对原始参数，不要再次编码。');
      if (/[\u0000-\u001f\u007f]/u.test(decoded)) return reject('路径段解码后含控制字符；请核对原始单段参数，编码不能使此值有效。');
    }
    // 静态路径优先，避免被宽泛事件模板冒认。
    const exact = routes.find(route => route.path === path);
    const template = exact?.path ?? routes.find(route => route.parts.length === parts.length && route.parts.every((part, index) =>
      /^\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(part) || part === parts[index]))?.path;
    return template ? { template } : reject('路径未匹配已登记的完整 GET 路径；请从 search 核对路径模板与参数位置，不要通过重复编码猜测入口。');
  };
}

// 保留请求策略对模板和 null 的原有处理，与服务程序错误反馈共用同一判断。
export function createPathMatcher(paths) {
  const inspect = createPathInspector(paths);
  return path => inspect(path).template;
}
