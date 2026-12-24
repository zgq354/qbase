const finder = (
  <>
    <rect width="40" height="40" rx="9" fill="#49acfa" />
    <path d="M24 0H31Q40 0 40 9V31Q40 40 31 40H23Q20 33 21 23H15Q16 10 24 0" fill="#e0f4ff" />
    <path
      d="M10 10v5m19-5v5M7 25q12 11 26 0"
      stroke="#103455"
      strokeWidth="2.1"
      strokeLinecap="round"
      fill="none"
    />
  </>
);
const explorer = (
  <>
    <path fill="#f4a525" d="M1 8Q1 5 4 5H16L20 9H36Q39 9 39 12V31H1Z" />
    <rect x="4" y="12" width="32" height="13" rx="2" fill="#fff6ce" />
    <path fill="#ffce52" d="M1 15H39V32Q39 36 35 36H5Q1 36 1 32Z" />
    <path fill="#1876bf" d="M8 24H32V31Q32 33 30 33H10Q8 33 8 31Z" />
    <rect x="15" y="26" width="10" height="2" rx="1" fill="#c4edff" />
  </>
);
const safari = (
  <>
    <rect width="40" height="40" rx="9" fill="#fafbff" />
    <circle cx="20" cy="20" r="17" fill="#1398ed" />
    <circle cx="20" cy="20" r="14" fill="none" stroke="#fff" strokeWidth="3" strokeDasharray="1 2.665" />
    <path fill="#fff" d="M8 32L17 17L23 23Z" />
    <path fill="#ff4945" d="M32 8L17 17L23 23Z" />
  </>
);
const edge = (
  <>
    <path fill="#1485db" d="M1 22A19 19 0 1 1 39 19Q38 28 24 25Q30 13 18 13Q8 12 1 22" />
    <path fill="#1559ae" d="M16 12C5 24 23 35 36 27C27 45 2 40 1 22Q6 11 16 12" />
    <path fill="#24c2a1" d="M1 21C1 1 30 -8 38 14Q39 25 24 25C34 14 9 4 1 21" />
  </>
);
const terminal = (
  <>
    <rect x="1" y="2" width="38" height="36" rx="7" fill="#252b34" stroke="#929aa6" strokeWidth="1.5" />
    <path
      d="M9 13l7 6-7 6m10 1h10"
      stroke="#f4f6f8"
      strokeWidth="2.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      fill="none"
    />
  </>
);
const notes = (
  <>
    <rect width="40" height="40" rx="9" fill="#fffdf6" />
    <path d="M0 11V9Q0 0 9 0H31Q40 0 40 9V11Z" fill="#ffce41" />
    <path d="M1 15h38M1 23h38M1 31h38" stroke="#d4d4d4" />
  </>
);
const notepad = (
  <>
    <rect x="5" y="4" width="30" height="35" rx="4" fill="#309ed6" />
    <path d="M7 7H33V30L28 35H7Z" fill="#edfaff" />
    <path d="M12 15h16m-16 6h16m-16 6h12" stroke="#5893b4" strokeWidth="2" />
    <path d="M11 3v5m6-5v5m6-5v5m6-5v5" stroke="#434e61" strokeWidth="3" strokeLinecap="round" />
  </>
);

const macApps = { 访达: finder, Safari: safari, 终端: terminal, 备忘录: notes };
const windowsApps = { 文件资源管理器: explorer, Edge: edge, 终端: terminal, 记事本: notepad };

export function PlaceholderApps({ mac, notify }: { mac: boolean; notify: (message: string) => void }) {
  return Object.entries(mac ? macApps : windowsApps).map(([label, icon]) => (
    <button
      className="placeholder-app"
      key={label}
      aria-label={label}
      title={label}
      onClick={() => notify("模拟应用：" + label + "（仅占位）")}
    >
      <svg viewBox="0 0 40 40" aria-hidden="true">
        {icon}
      </svg>
    </button>
  ));
}

export function SystemStatus({ mac }: { mac: boolean }) {
  return (
    <svg
      className="system-status"
      aria-hidden="true"
      viewBox={mac ? "0 0 78 18" : "0 0 44 18"}
      width={mac ? 78 : 44}
      height="18"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M1 6Q9 -1 17 6M4 9Q9 5 14 9M7 12Q9 10 11 12M9 15h.1" />
      <path d="M25 7h3l5-4v12l-5-4h-3z" fill="currentColor" strokeWidth="1" />
      <path d="M36 6q3 3 0 6m3-9q6 6 0 12" />
      {mac && (
        <>
          <rect x="54" y="4" width="20" height="10" rx="2.5" strokeWidth="1.2" />
          <path d="M76 8v2" />
          <rect x="56" y="6" width="13" height="6" rx="1" fill="currentColor" stroke="none" />
        </>
      )}
    </svg>
  );
}
