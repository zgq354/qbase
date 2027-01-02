import { createRoot } from "react-dom/client";
import { AppRoot } from "./AppRoot";
import { isNavKey, preloadMain } from "./surfaces/MainWindowSurface";
import { hydrateBootstrap } from "./data/bootstrap";
import { initializeHostSession } from "./platform/host/host-session";
import { connect } from "./client";
import { createDaemonQueryClient, qbaseKeys } from "./data/queries";
import { createProductionHost } from "./platform/host/production-host";
import { createAppRouter } from "./router";
import { useAppStore } from "./store/app-store";
import { startLazyModule } from "./platform/module-loader";
import { loadSettingsModule } from "./surfaces/SettingsWindowSurface";

const { presentation, connection } = initializeHostSession();
const router = createAppRouter();
const host = createProductionHost(presentation);
const queryClient = createDaemonQueryClient();
const [,, vaultKey = "", section = ""] = router.history.location.pathname.split("/");
if (host.initialSurface === "main") {
  preloadMain(connection.shellHint, isNavKey(section) ? section : "overview");
} else if (host.initialSurface === "settings") {
  startLazyModule(loadSettingsModule);
}

const root = createRoot(document.getElementById("app")!);
let mounted = false;

const onExpired = () => {
  void queryClient.cancelQueries();
  if (!useAppStore.getState().upgradeRequired) useAppStore.getState().markSessionExpired();
  if (mounted) return;
  root.render(
    <AppRoot runtime={null} hostFallback={host} queryClient={queryClient} router={router} />,
  );
};

connect(connection, onExpired, (upgradeRequired) => {
  useAppStore.setState({ upgradeRequired, sessionExpired: false });
  void queryClient.cancelQueries();
}, async (reader, health, signal) => {
  if (host.initialSurface === "main") await hydrateBootstrap(queryClient, reader, health, vaultKey, signal);
})
  .then((client) => {
    if (!client.isActive()) return;
    queryClient.setQueryData(qbaseKeys.health, client.initialHealth);
    mounted = true;
    root.render(
      <AppRoot
        runtime={{ client, host }}
        hostFallback={host}
        queryClient={queryClient}
        router={router}
      />,
    );
  })
  .catch(onExpired);
