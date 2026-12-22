import { Dialog, DialogBody, DialogHeader } from "../../src/components/Dialog";
import type { PreviewPlatform } from "../config";
import type { MockDirectoryPreset } from "./mock-client";

export type MockDirectoryPickerProps = {
  open: boolean;
  platform: PreviewPlatform;
  presets: MockDirectoryPreset[];
  onSelect: (path: string) => void;
  onCancel: () => void;
};

export function MockDirectoryPicker({
  open,
  platform,
  presets,
  onSelect,
  onCancel,
}: MockDirectoryPickerProps) {
  const osLabel = platform === "macos" ? "macOS 访达" : "Windows 资源管理器";

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onCancel()} size="md" nested>
      <DialogHeader
        title={`模拟 ${osLabel} 目录选择器`}
        description="点击下方任一预设目录，测试不同接入分支与云盘风险提示。"
      />
      <DialogBody>
        <div className="preview-picker-list">
          {presets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="preview-picker-item"
              onClick={() => onSelect(preset.path)}
            >
              <div className="preview-picker-head">
                <strong>{preset.title}</strong>
                <span className="pill-badge">{preset.badge}</span>
              </div>
              <p className="muted-copy preview-picker-desc">{preset.description}</p>
              <code className="preview-picker-path">{preset.path}</code>
            </button>
          ))}
        </div>
        <div className="onboarding-actions preview-picker-actions">
          <button type="button" className="mini-btn" onClick={onCancel}>
            取消选择
          </button>
        </div>
      </DialogBody>
    </Dialog>
  );
}
