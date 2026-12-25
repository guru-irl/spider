import { it } from "vitest";
import { recoveryCase } from "./relocate-relay-recovery-case";

it("finishes the same relay after a lost stop reply", () => recoveryCase("stop reply"), 90_000);
