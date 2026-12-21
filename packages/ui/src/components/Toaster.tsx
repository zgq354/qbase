import { Toaster, toast } from "sonner";
import type { ResolvedTheme } from "../hooks";

export { toast };

export const TOAST_TOP_OFFSET_PX = 64;
export const TOAST_DURATION_MS = 4000;

export type AppToasterProps = {
  theme: ResolvedTheme;
};

export function AppToaster({ theme }: AppToasterProps) {
  return (
    <Toaster
      className="qbase-toaster"
      theme={theme}
      position="top-center"
      offset={{ top: TOAST_TOP_OFFSET_PX }}
      mobileOffset={{ top: TOAST_TOP_OFFSET_PX }}
      duration={TOAST_DURATION_MS}
      richColors
      closeButton
      toastOptions={{
        className: "qbase-toast",
      }}
    />
  );
}
