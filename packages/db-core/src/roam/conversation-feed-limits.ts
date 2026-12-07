// Leaf module: ordinary artifact transfers need these caps, not the feed implementation.
export const CONVERSATION_FEED_MAX_LOAD = 6;
export const CONVERSATION_PAGE_BYTES: number = 1024 * 1024;
export const CONVERSATION_WIRE_BYTES: number = CONVERSATION_PAGE_BYTES + 1024;
export const CONVERSATION_ARTIFACT_CHUNKS = 64;
export const CONVERSATION_MANIFEST_PAGE_BYTES: number = 8 * 1024;
