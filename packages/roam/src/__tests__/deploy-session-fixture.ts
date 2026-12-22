import { uuidv7 } from "@earendil-works/pi-ai";

/** Pi uses uuidv7(). Numbered fixtures also need stable IDs across replays. */
export function piSessionId(index?: number): string {
  return index === undefined ? uuidv7() : `019f9857-13b4-7729-8aca-${index.toString(16).padStart(12, "0")}`;
}
