import { it } from "vitest";
import { recoveryCase } from "./relocate-relay-recovery-case";

it("finishes the same relay after a lost second check", () => recoveryCase("second check"), 90_000);
