import type { ExtensionContext } from '@earendil-works/pi-coding-agent';

export interface StopIntent {
  requested(): boolean;
  request(context: Pick<ExtensionContext, 'shutdown'> | null | undefined): void;
}

export function createStopIntent(): StopIntent {
  let requested = false;
  return {
    requested: () => requested,
    request(context: Pick<ExtensionContext, 'shutdown'> | null | undefined): void {
      if (!context) return;
      const previous = requested;
      requested = true;
      try { context.shutdown(); }
      catch (error) { requested = previous; throw error; }
    },
  };
}
