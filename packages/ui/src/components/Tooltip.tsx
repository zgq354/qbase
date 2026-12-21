import type { ReactElement, ReactNode } from "react";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";

export type AppTooltipProviderProps = {
  children: ReactNode;
  delayDuration?: number;
  skipDelayDuration?: number;
};

export function AppTooltipProvider({
  children,
  delayDuration = 200,
  skipDelayDuration = 300,
}: AppTooltipProviderProps) {
  return (
    <TooltipPrimitive.Provider delayDuration={delayDuration} skipDelayDuration={skipDelayDuration}>
      {children}
    </TooltipPrimitive.Provider>
  );
}

export type TooltipSide = "top" | "right" | "bottom" | "left";

export type TooltipProps = {
  content?: ReactNode;
  side?: TooltipSide;
  align?: "start" | "center" | "end";
  sideOffset?: number;
  /**
   * Wrap a disabled interactive control in a keyboard-focusable span so hover
   * and focus-visible tooltips remain reachable on disabled buttons.
   */
  disabledTrigger?: boolean;
  children: ReactElement;
};

export function Tooltip({
  content,
  side = "top",
  align = "center",
  sideOffset = 6,
  disabledTrigger = false,
  children,
}: TooltipProps) {
  if (content === undefined || content === null || content === "" || content === false) {
    return children;
  }

  return (
    <TooltipPrimitive.Root>
      <TooltipPrimitive.Trigger asChild>
        {disabledTrigger ? (
          <span className="tooltip-trigger-wrap" tabIndex={0}>
            {children}
          </span>
        ) : (
          children
        )}
      </TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          className="qbase-tooltip"
          side={side}
          align={align}
          sideOffset={sideOffset}
          collisionPadding={8}
        >
          {content}
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
}
