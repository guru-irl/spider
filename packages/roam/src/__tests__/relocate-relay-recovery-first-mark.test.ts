import { it } from "vitest";
import { recoveryCase } from "./relocate-relay-recovery-case";

it("finishes the same relay after a lost first mark reply", () => recoveryCase("first mark reply"), 90_000);
