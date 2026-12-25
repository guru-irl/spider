import { it } from "vitest";
import { recoveryCase } from "./relocate-relay-recovery-case";

it("finishes the same relay after a lost second mark reply", () => recoveryCase("second mark reply"), 90_000);
