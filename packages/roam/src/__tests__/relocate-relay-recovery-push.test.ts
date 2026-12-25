import { it } from "vitest";
import { recoveryCase } from "./relocate-relay-recovery-case";

it("finishes the same relay after a lost second push reply", () => recoveryCase("second push reply"), 90_000);
