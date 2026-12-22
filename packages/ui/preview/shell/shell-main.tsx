import { createRoot } from "react-dom/client";
import { PreviewShell } from "./PreviewShell";
import "./preview.css";

const container = document.getElementById("preview-shell");
if (container) {
  createRoot(container).render(<PreviewShell />);
}
