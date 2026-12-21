import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { connect, desktop, expired, guiUpdate, initialSurface, openSurface, type Client } from "./client";
import { AppToaster } from "./components/Toaster";
import { AppTooltipProvider } from "./components/Tooltip";
import { createDaemonQueryClient } from "./data/queries";
import { useResolvedTheme, useTheme } from "./hooks";
import { AppShellContext, createAppRouter } from "./router";
import { useAppStore } from "./store/app-store";
import "sonner/dist/styles.css";
import "./style.css";

const queryClient = createDaemonQueryClient();
const router = createAppRouter();

function App({ client }: { client: Client }) {
  const [theme, setTheme] = useTheme();
  const resolvedTheme = useResolvedTheme(theme);
  const sessionExpired = useAppStore((s) => s.sessionExpired);

  useEffect(() => {
    if (sessionExpired) {
      void queryClient.cancelQueries();
    }
  }, [sessionExpired]);

  return (
    <QueryClientProvider client={queryClient}>
      <AppShellContext.Provider
        value={{
          client,
          guiUpdate,
          desktop,
          initialSurface,
          expiredMessage: expired,
          theme,
          onThemeChange: setTheme,
          onOpenDesktopSettings: () => openSurface("settings"),
        }}
      >
        <AppTooltipProvider>
          <RouterProvider router={router} />
          <AppToaster theme={resolvedTheme} />
        </AppTooltipProvider>
      </AppShellContext.Provider>
    </QueryClientProvider>
  );
}

const root = createRoot(document.getElementById("app")!);
let mounted = false;

const onExpired = () => {
  void queryClient.cancelQueries();
  useAppStore.getState().markSessionExpired();
  if (mounted) return;
  root.render(
    <main className="expired-screen">
      <div className="card empty-card">
        <h2>无法建立会话</h2>
        <p className="muted-copy">{expired}。</p>
      </div>
    </main>,
  );
};

connect(onExpired)
  .then((client) => {
    mounted = true;
    root.render(<App client={client} />);
  })
  .catch(onExpired);
