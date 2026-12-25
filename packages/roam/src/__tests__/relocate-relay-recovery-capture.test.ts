import { it } from "vitest";
import { recoveryCase } from "./relocate-relay-recovery-case";

it("finishes the same relay after a lost first capture reply", () => recoveryCase("first capture reply"), 90_000);
