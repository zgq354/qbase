import { useEffect, type ReactNode, type RefObject } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useLayer } from "../platform/layers/LayerProvider";

export type DialogSize = "sm" | "md" | "lg";

export type DialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  size?: DialogSize;
  closeOnBackdrop?: boolean;
  closeOnEscape?: boolean;
  nested?: boolean;
  returnFocusTo?: RefObject<HTMLElement | null>;
  className?: string;
  children: ReactNode;
};

let openDialogCount = 0;

function isInsideAnotherDialog(target: EventTarget | null): boolean {
  if (typeof Element === "undefined" || !(target instanceof Element)) return false;
  return Boolean(target.closest('[role="dialog"], [data-nested-dialog="true"]'));
}

export function Dialog({
  open,
  onOpenChange,
  size = "md",
  closeOnBackdrop = true,
  closeOnEscape = true,
  nested = false,
  returnFocusTo,
  className,
  children,
}: DialogProps) {
  const { container, style } = useLayer("dialog", open);
  // Static CSS body scroll lock (`body.ds-dialog-open { overflow: hidden; }`) avoids
  // runtime stylesheet injection from `react-remove-scroll` under strict `style-src 'self'` CSP.
  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    openDialogCount += 1;
    document.body.classList.add("ds-dialog-open");
    return () => {
      openDialogCount = Math.max(0, openDialogCount - 1);
      if (openDialogCount === 0) {
        document.body.classList.remove("ds-dialog-open");
      }
    };
  }, [open]);

  const guardOutside = (e: Event) => {
    if (!closeOnBackdrop || isInsideAnotherDialog(e.target)) {
      e.preventDefault();
    }
  };

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange} modal={false}>
      <DialogPrimitive.Portal container={container ?? undefined}>
        {open && (
          <div
            style={style}
            className="ds-dialog-overlay"
            data-state="open"
            data-nested-dialog={nested ? "true" : undefined}
            aria-hidden="true"
            onClick={closeOnBackdrop ? () => onOpenChange(false) : undefined}
          />
        )}
        <DialogPrimitive.Content
          style={style}
          aria-modal="true"
          data-nested-dialog={nested ? "true" : undefined}
          className={`ds-dialog-content ds-dialog-${size}${className ? ` ${className}` : ""}`}
          onPointerDownOutside={guardOutside}
          onFocusOutside={guardOutside}
          onInteractOutside={guardOutside}
          onEscapeKeyDown={(e) => {
            if (
              !closeOnEscape ||
              (!nested && typeof document !== "undefined" && document.querySelector('[data-nested-dialog="true"]'))
            ) {
              e.preventDefault();
            }
          }}
          onCloseAutoFocus={(e) => {
            const target = returnFocusTo?.current;
            if (target?.isConnected) {
              e.preventDefault();
              target.focus();
            }
          }}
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
        <button type="button" className="btn-secondary" onClick={onCancel} disabled={loading}>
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
