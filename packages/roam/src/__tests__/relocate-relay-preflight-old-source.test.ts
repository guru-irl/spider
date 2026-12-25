import { it } from "vitest";
import { preflightCase } from "./relocate-relay-preflight-case";

it("does not stop an older source", () => preflightCase("old source"), 90_000);
