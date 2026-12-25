import { it } from "vitest";
import { recoveryCase } from "./relocate-relay-recovery-case";

it("finishes the same relay after a lost second install reply", () => recoveryCase("second install reply"), 90_000);
