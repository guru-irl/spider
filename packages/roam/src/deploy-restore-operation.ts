import type { Session } from "./deploy-wire";
import type { Pin } from "./fleet-pin-types";

export type RestoreOperation = {step:'resume'}|{step:'restart';row:Session}|{step:'verify';launches:readonly Pin[]}|{step:'finish';proof:Pin};
