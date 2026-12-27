import { useEffect, useRef, useSyncExternalStore } from 'react';
import { DEFAULT_CANCELLED_MESSAGE, LiveRegistrationController, type ControllerConfig } from './liveRegistrationController';

/**
 * React wrapper: returns a stable controller (plan / attach / cancel / forget / rerun) and the *coarse* state map,
 * which only changes identity on status/stage/level/error transitions. The host component therefore does not
 * re-render per optimizer iteration; the registration panel subscribes to the fine-grained store itself
 * (see `useRegistrationStates`). `cfg` callbacks may change every render.
 */
export function useLiveRegistration(cfg: Omit<ControllerConfig, 'onChange'>) {
  const cfgRef = useRef(cfg);
  cfgRef.current = cfg;
  const ctrlRef = useRef<LiveRegistrationController | null>(null);
  if (!ctrlRef.current) {
    ctrlRef.current = new LiveRegistrationController({
      get subject() { return cfgRef.current.subject; },
      get sessionId() { return cfgRef.current.sessionId; },
      applyAffine: (p, i, a) => cfgRef.current.applyAffine(p, i, a),
      getReferenceOptions: (p) => cfgRef.current.getReferenceOptions?.(p) ?? {},
      cancelledMessage: () => cfgRef.current.cancelledMessage?.() ?? DEFAULT_CANCELLED_MESSAGE,
      onChange: () => {},
    });
  }
  const controller = ctrlRef.current;
  const states = useSyncExternalStore(controller.subscribeCoarse, controller.getCoarseStates);
  useEffect(() => () => controller.dispose(), [controller]);
  return { states, controller };
}

/** Fine-grained per-frame states (curves, iteration, metric, matrix) for components that draw them. */
export function useRegistrationStates(controller: LiveRegistrationController) {
  return useSyncExternalStore(controller.subscribe, controller.getStates);
}
