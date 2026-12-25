import { it } from "vitest";
import { recoveryCase } from "./relocate-relay-recovery-case";

it("finishes the same relay after a lost first pull reply", () => recoveryCase("first pull reply"), 90_000);
