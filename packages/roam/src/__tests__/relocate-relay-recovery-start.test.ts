import { it } from "vitest";
import { recoveryCase } from "./relocate-relay-recovery-case";

it("finishes the same relay after a lost start reply", () => recoveryCase("start reply"), 90_000);
