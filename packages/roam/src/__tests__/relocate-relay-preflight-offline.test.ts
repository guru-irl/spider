import { it } from "vitest";
import { preflightCase } from "./relocate-relay-preflight-case";

it("does not stop when the final destination is offline", () => preflightCase("offline destination"), 90_000);
