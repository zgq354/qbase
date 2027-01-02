// 素材库、工作区等独立业务域进入 api/<domain>.ts，不向 connect 追加扁平成员。
export const members = [
  "initialHealth", "preferences", "shellHint", "readBootstrap", "scope", "isActive",
  "disconnect", "read", "integrationsStatus", "readHealth", "checkUpdates", "checkUpdatesPassive",
  "openBackupDir", "registerObsidianVault", "openVault", "probeVault", "createVault", "versionNotice",
  "openLogs", "reportClientError", "unregisterVault", "attachVault", "updateAllSkills",
  "installIntegrationSkill", "uninstallIntegrationSkill", "write", "events",
];
