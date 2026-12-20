import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { connect, desktop, expired, guiUpdate, initialSurface, openSurface, type Client } from "./client";
import { createDaemonQueryClient } from "./data/queries";
import { useTheme } from "./hooks";
import { AppShellContext, createAppRouter } from "./router";
import "./style.css";

const queryClient = createDaemonQueryClient();
const router = createAppRouter();

function App({ client, sessionExpired }: { client: Client; sessionExpired: boolean }) {
  const [theme, setTheme] = useTheme();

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
          sessionExpired,
          expiredMessage: expired,
          theme,
          onThemeChange: setTheme,
          onOpenDesktopSettings: () => openSurface("settings"),
        }}
      >
        <RouterProvider router={router} />
      </AppShellContext.Provider>
    </QueryClientProvider>
  );
}

const root = createRoot(document.getElementById("app")!);
let mountedClient: Client | undefined;

const onExpired = () => {
  void queryClient.cancelQueries();
  if (mountedClient) {
    root.render(<App client={mountedClient} sessionExpired={true} />);
    return;
  }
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
    mountedClient = client;
    root.render(<App client={client} sessionExpired={false} />);
  })
  .catch(onExpired);
