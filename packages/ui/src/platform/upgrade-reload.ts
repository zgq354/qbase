// 每个浏览器标签页对同一实例至多重载一次。界面只持有操作，不保存实例标识。
export function prepareUpgradeReload(instanceId: string): (() => void) | undefined {
  const key = "qbase:upgrade-reload:" + instanceId;
  try {
    if (sessionStorage.getItem(key) !== null) return;
  } catch {
    return;
  }
  return () => {
    try {
      if (sessionStorage.getItem(key) !== null) return;
      sessionStorage.setItem(key, "1");
      window.location.reload();
    } catch {
      // 存储不可用时保留重启提示。
    }
  };
}
