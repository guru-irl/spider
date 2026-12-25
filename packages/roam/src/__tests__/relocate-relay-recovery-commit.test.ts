import { it } from "vitest";
import { recoveryCase } from "./relocate-relay-recovery-case";

it("finishes the same relay after a lost hub commit reply", () => recoveryCase("hub commit reply"), 90_000);
