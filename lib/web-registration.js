// 路由注册边界：把 dsh-purge 注册到宿主 webServer 的动作收敛到这一处。
//
// 为什么单独成文件：兼容矩阵需要**加载主仓真实注册代码**去验证各宿主版本的
// 签名契约。若注册逻辑埋在 lib/index.js 的闭包里，测试只能手工拿假宿主调一遍
// —— 那种 fixture 只能验证它自己，验证不了主仓（假绿）。
//
// 本文件不引入任何宿主 API 依赖，只做「把 spec 交给宿主」这一件事：
//   - registerPluginRoute：带 label 的注册路径（主仓 13 条 exact 路由用这条）
//   - registerRoute：      不带 label 的注册路径（主仓 2 组 prefix 路由用这条）
//
// ★ 两条路径的共同契约：**第一参永远是 object spec**，绝不使用位置参数。
//   依据是主仓 lib/index.js 的真实调用点（register(spec, label) / register(spec)）。
//   宿主若在更早的版本用位置参数，那属于宿主变更，需要在此显式降级处理，
//   而不是由测试 fixture 凭空假设某个版本"应该是"位置参数。

/**
 * 注册一条带调试标签的路由。
 *
 * @param {object} webServer 宿主注入的 webServer。
 * @param {object} spec      路由描述：{kind, path, handler}。
 * @param {string} [label]   调试标签，作为第二参交给宿主。
 * @returns {*} 宿主返回的 disposer（形态由宿主决定，原样透出）。
 */
export function registerPluginRoute(webServer, spec, label) {
  return webServer.register({ ...spec }, label);
}

/**
 * 注册一条不带标签的路由。宿主拒收时记警告并返回空 disposer，不阻断其余路由。
 *
 * @param {object} webServer 宿主注入的 webServer。
 * @param {object} spec      路由描述：{kind, path, handler}。
 * @returns {*} 宿主返回的 disposer；出错时返回空函数。
 */
export function registerRoute(webServer, spec) {
  try {
    return webServer.register({ ...spec });
  } catch (e) {
    console.warn("[dsh-purge] route", spec?.path, String(e && e.message ? e.message : e));
    return () => {};
  }
}
