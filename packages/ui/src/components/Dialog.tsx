import type { ReactNode } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";

export type DialogSize = "sm" | "md" | "lg";

export type DialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  size?: DialogSize;
  closeOnBackdrop?: boolean;
  closeOnEscape?: boolean;
  className?: string;
  children: ReactNode;
};

export function Dialog({
  open,
  onOpenChange,
  size = "md",
  closeOnBackdrop = true,
  closeOnEscape = true,
  className,
  children,
}: DialogProps) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="ds-dialog-overlay" />
        <DialogPrimitive.Content
          className={`ds-dialog-content ds-dialog-${size}${className ? ` ${className}` : ""}`}
          onPointerDownOutside={closeOnBackdrop ? undefined : (e) => e.preventDefault()}
          onInteractOutside={closeOnBackdrop ? undefined : (e) => e.preventDefault()}
          onEscapeKeyDown={closeOnEscape ? undefined : (e) => e.preventDefault()}
        >
          {children}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

export type DialogHeaderProps = {
  title: string;
  description?: string;
  showClose?: boolean;
};

export function DialogHeader({ title, description, showClose = true }: DialogHeaderProps) {
  return (
    <div className="ds-dialog-header">
      <div className="ds-dialog-header-text">
        <DialogPrimitive.Title className="ds-dialog-title">{title}</DialogPrimitive.Title>
        {description ? (
          <DialogPrimitive.Description className="ds-dialog-description">{description}</DialogPrimitive.Description>
        ) : (
          <DialogPrimitive.Description className="sr-only">{title}</DialogPrimitive.Description>
        )}
      </div>
      {showClose && (
        <DialogPrimitive.Close asChild>
          <button type="button" className="icon-btn ds-dialog-close" aria-label="关闭弹窗">
            ×
          </button>
        </DialogPrimitive.Close>
      )}
    </div>
  );
}

export function DialogBody({ children }: { children: ReactNode }) {
  return <div className="ds-dialog-body">{children}</div>;
}

export type DialogFooterProps = {
  variant?: "default" | "destructive";
  cancelLabel?: string;
  confirmLabel?: string;
  onCancel?: () => void;
  onConfirm?: () => void;
  confirmDisabled?: boolean;
  loading?: boolean;
  children?: ReactNode;
};

export function DialogFooter({
  variant = "default",
  cancelLabel = "取消",
  confirmLabel = "确认",
  onCancel,
  onConfirm,
  confirmDisabled = false,
  loading = false,
  children,
}: DialogFooterProps) {
  if (children) {
    return <div className="ds-dialog-footer">{children}</div>;
  }
  return (
    <div className="ds-dialog-footer">
      {onCancel && (
        <button type="button" className="mini-btn" onClick={onCancel} disabled={loading}>
          {cancelLabel}
        </button>
      )}
      {onConfirm && (
        <button
          type="button"
          className={variant === "destructive" ? "btn-destructive" : "btn-primary"}
          onClick={onConfirm}
          disabled={confirmDisabled || loading}
        >
          {loading ? "处理中…" : confirmLabel}
        </button>
      )}
    </div>
  );
}
