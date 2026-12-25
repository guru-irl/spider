import { it } from "vitest";
import { recoveryCase } from "./relocate-relay-recovery-case";

it("finishes the same relay after a lost final commit reply", () => recoveryCase("final commit reply"), 90_000);
