// 每个浏览器标签页对同一实例至多重载一次。渲染与执行分别检查标记，界面不保存实例标识。
export function prepareUpgradeReload(instanceId: string, reload = () => window.location.reload()) {
  const key = "qbase:upgrade-reload:" + instanceId;
  function available() {
    try {
      return sessionStorage.getItem(key) === null;
    } catch {
      return false;
    }
  }
  return {
    available,
    run() {
      if (!available()) return;
      try {
        sessionStorage.setItem(key, "1");
        reload();
      } catch {
        // 存储或重载不可用时保留重启提示。
      }
    },
  };
}
