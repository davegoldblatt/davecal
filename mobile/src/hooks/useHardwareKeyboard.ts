import { useEffect, useRef } from "react";
import {
  addNativeKeyCommandListener,
  type NativeKeyCommandPayload,
  setNativeKeyboardOverlayContext,
} from "../../modules/davecal-key-commands/src";
import {
  evaluateMobileHardwareKeyEvent,
  type MobileHardwareKeyboardContext,
  type MobileKeyboardDecision,
} from "./keyboardHelpers";

export interface UseHardwareKeyboardOptions {
  enabled: boolean;
  context: MobileHardwareKeyboardContext;
  onDecision: (decision: MobileKeyboardDecision) => void;
}

export function useHardwareKeyboard(options: UseHardwareKeyboardOptions): void {
  const { enabled, context, onDecision } = options;
  const latestRef = useRef({ enabled, context, onDecision });
  latestRef.current = { enabled, context, onDecision };

  const listNavigationActive =
    enabled &&
    (context.activeOverlay === "search" ||
      context.activeOverlay === "command-center");
  const quickCreateActive = enabled && context.activeOverlay === "quick-create";

  useEffect(() => {
    setNativeKeyboardOverlayContext({
      listNavigationActive,
      quickCreateActive,
    });
  }, [listNavigationActive, quickCreateActive]);

  useEffect(() => {
    return () => {
      setNativeKeyboardOverlayContext({
        listNavigationActive: false,
        quickCreateActive: false,
      });
    };
  }, []);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const sub = addNativeKeyCommandListener((payload: NativeKeyCommandPayload) => {
      const cur = latestRef.current;
      if (!cur.enabled) return;
      const decision = evaluateMobileHardwareKeyEvent(payload, cur.context);
      if (decision.kind !== "ignore") {
        cur.onDecision(decision);
      }
    });
    return () => {
      sub.remove();
    };
  }, [enabled]);
}
