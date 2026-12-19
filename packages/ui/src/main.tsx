import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  connect,
  desktop,
  expired,
  guiUpdate,
  initialSurface,
  openSurface,
  subscribeBrowserSurface,
  type Client,
  type Surface,
} from "./client";
import { useTheme } from "./hooks";
import { MainWindowSurface } from "./surfaces/MainWindowSurface";
import { SettingsWindowSurface } from "./surfaces/SettingsWindowSurface";
import "./style.css";

function App({ client, sessionExpired }: { client: Client; sessionExpired: boolean }) {
  const [surface, setSurface] = useState<Surface>(initialSurface);
  const [theme, setTheme] = useTheme();

  useEffect(() => {
    return subscribeBrowserSurface(setSurface);
  }, []);

  if (surface === "settings") {
    return (
      <SettingsWindowSurface
        client={client}
        theme={theme}
        onThemeChange={setTheme}
        guiUpdate={guiUpdate}
        desktop={desktop}
        sessionExpired={sessionExpired}
        expiredMessage={expired}
        onBackToMain={desktop ? undefined : () => openSurface("main")}
      />
    );
  }

  return (
    <MainWindowSurface
      client={client}
      guiUpdate={guiUpdate}
      desktop={desktop}
      sessionExpired={sessionExpired}
      expiredMessage={expired}
      onOpenSettings={() => openSurface("settings")}
    />
  );
}

const root = createRoot(document.getElementById("app")!);
let mountedClient: Client | undefined;

const onExpired = () => {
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
