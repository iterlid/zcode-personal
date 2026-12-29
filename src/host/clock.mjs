// 后台服务里「业务时间」的来源：重置台账的冷却期、接续登记的有效期、额度缓存的保质期都按它算。
// 平时就是真实时间。
//
// 回归测试设了环境变量 ZCPERSONAL_TEST_CLOCK=1 之后，服务多出一个只有测试才有的接口 POST /__test/clock
// （请求体 { jumpMs }，一共拨了多少），把时间往前拨；回归脚本同时拨动页面里的时钟（test-fixtures/fake-clock.js），两边一起走。
// 这样回归里不用真的等台账期过期、登记作废，几秒钟的事一瞬间就过去。
//
// 等外部东西就绪的循环（比如等 ZCode 的调试端口）不走这里，照旧看真实时间。
export function createClock() {
  let jump = 0;
  const now = () => Date.now() + jump;
  return {
    now,
    // 拨到「一共拨了 total 毫秒」。只能往前、不能往回：total 不比已经拨的量大就不动。
    // 记的是总量而不是增量：服务重新启动后时钟从零开始，回归脚本下一次拨动会把总量补上
    setJump: (total) => {
      jump = Math.max(jump, Math.max(0, Number(total) || 0));
      return jump;
    },
    get jump() {
      return jump;
    },
  };
}
