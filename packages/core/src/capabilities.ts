// AUTO-GENERATED from docs/spec/capabilities.json by pnpm spec:sync
export const CAPABILITIES = {
  TRAY_MENU: "tray.menu",
  TRAY_ACTION: "tray.action",
  INTEGRATIONS_SKILL_UNINSTALL: "integrations.skill_uninstall",
  INTEGRATIONS_SKILL_UPDATE_CHECK: "integrations.skill_update_check",
  INTEGRATIONS_SKILL_BUNDLE_V1: "integrations.skill_bundle.v1",
  VAULTS_UNREGISTER: "vaults.unregister",
  HTTP_BOOTSTRAP_V1: "http.bootstrap.v1",
  OBSIDIAN_REGISTER: "obsidian.register",
  DIAGNOSTICS_OPEN_LOGS: "diagnostics.open_logs",
  DIAGNOSTICS_CLIENT_ERROR: "diagnostics.client_error",
  HTTP_PREFERENCES_V1: "http.preferences.v1",
  UPDATE_PASSIVE_CHECK: "update.passive_check",
  UPDATE_VERSION_NOTICE: "update.version_notice",
  HOST_AUTOSTART: "host.autostart",
  HOST_CLI_LAUNCHER: "host.cli_launcher",
  HOST_SERVICE_LIFECYCLE: "host.service_lifecycle",
  HOST_DIRECTORY_PICKER: "host.directory_picker",
  HOST_SERVICE_UPDATE_ALL: "host.service_update_all",
  HOST_SETTINGS_SECTION_ANCHOR: "host.settings_section_anchor",
  OPEN_VAULT: "open_vault",
  INSTALL_SKILL: "install_skill",
  COPY_LAUNCH_COMMAND: "copy_launch_command",
  COPY_STARTER_PROMPT: "copy_starter_prompt",
} as const;

export const DAEMON_FEATURE_CAPABILITIES = [
  CAPABILITIES.TRAY_MENU,
  CAPABILITIES.TRAY_ACTION,
  CAPABILITIES.INTEGRATIONS_SKILL_UNINSTALL,
  CAPABILITIES.VAULTS_UNREGISTER,
  CAPABILITIES.HTTP_BOOTSTRAP_V1,
] as const;
export type DaemonFeatureCapability = (typeof DAEMON_FEATURE_CAPABILITIES)[number];

export const HTTP_CAPABILITIES = [
  CAPABILITIES.INTEGRATIONS_SKILL_UPDATE_CHECK,
  CAPABILITIES.INTEGRATIONS_SKILL_BUNDLE_V1,
  CAPABILITIES.OBSIDIAN_REGISTER,
  CAPABILITIES.DIAGNOSTICS_OPEN_LOGS,
  CAPABILITIES.DIAGNOSTICS_CLIENT_ERROR,
  CAPABILITIES.HTTP_PREFERENCES_V1,
  CAPABILITIES.UPDATE_PASSIVE_CHECK,
  CAPABILITIES.UPDATE_VERSION_NOTICE,
] as const;
export type HttpCapability = (typeof HTTP_CAPABILITIES)[number];

export const HOST_CAPABILITIES = [
  CAPABILITIES.HOST_AUTOSTART,
  CAPABILITIES.HOST_CLI_LAUNCHER,
  CAPABILITIES.HOST_SERVICE_LIFECYCLE,
  CAPABILITIES.HOST_DIRECTORY_PICKER,
  CAPABILITIES.HOST_SERVICE_UPDATE_ALL,
  CAPABILITIES.HOST_SETTINGS_SECTION_ANCHOR,
] as const;
export type HostCapability = (typeof HOST_CAPABILITIES)[number];

export const CONNECTOR_CAPABILITIES = [
  CAPABILITIES.OPEN_VAULT,
  CAPABILITIES.INSTALL_SKILL,
  CAPABILITIES.COPY_LAUNCH_COMMAND,
  CAPABILITIES.COPY_STARTER_PROMPT,
] as const;
export type ConnectorCapability = (typeof CONNECTOR_CAPABILITIES)[number];

export type CapabilityId = DaemonFeatureCapability | HttpCapability | HostCapability | ConnectorCapability;

export const CAPABILITY_CATALOG = [
  {"id":"tray.menu","scope":"daemon","consumers":["shell"]},
  {"id":"tray.action","scope":"daemon","consumers":["shell"]},
  {"id":"integrations.skill_uninstall","scope":"daemon","consumers":["ui"]},
  {"id":"integrations.skill_update_check","scope":"http","consumers":["ui"]},
  {"id":"integrations.skill_bundle.v1","scope":"http","consumers":["ui"]},
  {"id":"vaults.unregister","scope":"daemon","consumers":["ui"]},
  {"id":"http.bootstrap.v1","scope":"daemon","consumers":["ui"]},
  {"id":"obsidian.register","scope":"http","consumers":["ui"]},
  {"id":"diagnostics.open_logs","scope":"http","consumers":["ui"]},
  {"id":"diagnostics.client_error","scope":"http","consumers":["ui"]},
  {"id":"http.preferences.v1","scope":"http","consumers":["ui"]},
  {"id":"update.passive_check","scope":"http","consumers":["ui"]},
  {"id":"update.version_notice","scope":"http","consumers":["ui"]},
  {"id":"host.autostart","scope":"host","consumers":["ui"],"surface":"settings"},
  {"id":"host.cli_launcher","scope":"host","consumers":["ui"],"surface":"settings"},
  {"id":"host.service_lifecycle","scope":"host","consumers":["ui"],"surface":"settings"},
  {"id":"host.directory_picker","scope":"host","consumers":["ui"],"surface":"main"},
  {"id":"host.service_update_all","scope":"host","consumers":["ui"],"surface":"settings"},
  {"id":"host.settings_section_anchor","scope":"host","consumers":["ui"],"surface":"main"},
  {"id":"open_vault","scope":"connector","consumers":["ui"]},
  {"id":"install_skill","scope":"connector","consumers":["ui"]},
  {"id":"copy_launch_command","scope":"connector","consumers":["ui"]},
  {"id":"copy_starter_prompt","scope":"connector","consumers":["ui"]},
] as const;
