import { createRoot } from "react-dom/client";
import { AppRoot } from "./AppRoot";
import { connect } from "./client";
import { createDaemonQueryClient } from "./data/queries";
import { createProductionHost } from "./platform/production-host";
import { createAppRouter } from "./router";
import { useAppStore } from "./store/app-store";

const queryClient = createDaemonQueryClient();
const router = createAppRouter();
const host = createProductionHost();

const root = createRoot(document.getElementById("app")!);
let mounted = false;

const onExpired = () => {
  void queryClient.cancelQueries();
  useAppStore.getState().markSessionExpired();
  if (mounted) return;
  root.render(
    <AppRoot runtime={null} hostFallback={host} queryClient={queryClient} router={router} />,
  );
};

connect(onExpired)
  .then((client) => {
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
