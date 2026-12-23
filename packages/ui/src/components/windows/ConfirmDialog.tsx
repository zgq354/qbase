import type { ReactNode } from "react";
import { Dialog, DialogBody, DialogFooter, DialogHeader, type DialogSize } from "../Dialog";
import { useWindows, type WindowContext, type WindowHandle } from "../../platform/windows/WindowProvider";

export type ConfirmDialogOptions = {
  title: string;
  description?: string;
  content?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "default" | "destructive";
  destructive?: boolean;
  closeOnBackdrop?: boolean;
  size?: DialogSize;
};

function ConfirmDialog({
  ctx,
  title,
  description,
  content,
  confirmLabel,
  cancelLabel,
  tone,
  destructive = tone === "destructive",
  closeOnBackdrop = true,
  size = "sm",
}: ConfirmDialogOptions & { ctx: WindowContext<boolean> }) {
  return (
    <Dialog
      open
      size={size}
      closeOnBackdrop={closeOnBackdrop}
      closeOnEscape={false}
      onOpenChange={open => !open && ctx.dismiss()}
    >
      <DialogHeader title={title} {...(description !== undefined ? { description } : {})} showClose={!destructive} />
      {content != null && <DialogBody>{content}</DialogBody>}
      <DialogFooter
        variant={destructive ? "destructive" : "default"}
        cancelLabel={cancelLabel ?? "取消"}
        confirmLabel={confirmLabel ?? "确认"}
        onCancel={() => ctx.close(false)}
        onConfirm={() => ctx.close(true)}
      />
    </Dialog>
  );
}

export function useConfirmDialog() {
  const { open } = useWindows();
  return (options: ConfirmDialogOptions): WindowHandle<boolean> =>
    open<boolean>(ctx => <ConfirmDialog ctx={ctx} {...options} />);
}
