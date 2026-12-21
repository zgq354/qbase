import { useState } from "react";
import { StableCopyLabel } from "./StableCopyLabel";
import { toast } from "./Toaster";

export type CopyCommandButtonProps = {
  command: string;
  idleLabel?: string;
  className?: string;
};

export function CopyCommandButton({
  command,
  idleLabel = "复制命令",
  className = "mini-btn",
}: CopyCommandButtonProps) {
  const [copied, setCopied] = useState(false);

  function handleCopy() {
    if (!navigator.clipboard?.writeText) {
      toast.error("复制失败");
      return;
    }
    navigator.clipboard.writeText(command).then(
      () => {
        setCopied(true);
        toast.success("已复制命令");
        window.setTimeout(() => setCopied(false), 1800);
      },
      () => {
        toast.error("复制失败");
      },
    );
  }

  return (
    <button type="button" className={className} onClick={handleCopy}>
      <StableCopyLabel copied={copied} idleLabel={idleLabel} />
    </button>
  );
}
