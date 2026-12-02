export function createIntercomForwardBudget() {
  const origins = new Map<string, number>(), destinations = new Map<string, number>();
  let total = 0;
  function drop(bucket: Map<string, number>, key: string) {
    const count = bucket.get(key)!;
    if (count === 1) bucket.delete(key);
    else bucket.set(key, count - 1);
  }
  return {
    tryReserveDelivery(originBoxId: string | null, destinationMachineId: string): (() => void) | null {
      const origin = originBoxId === null ? 0 : origins.get(originBoxId) ?? 0;
      const destination = destinations.get(destinationMachineId) ?? 0;
      if (origin >= 4 || destination >= 4 || total >= 8) return null;
      if (originBoxId !== null) origins.set(originBoxId, origin + 1);
      destinations.set(destinationMachineId, destination + 1);
      total++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (originBoxId !== null) drop(origins, originBoxId);
        drop(destinations, destinationMachineId);
        total--;
      };
    },
  };
}
