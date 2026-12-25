import { it } from "vitest";
import { preflightCase } from "./relocate-relay-preflight-case";

it("does not stop for an older destination", () => preflightCase("old destination"), 90_000);
