export async function readArtifactInput(limit: number, supplied?: Buffer): Promise<Buffer> {
  if (supplied !== undefined) {
    if (supplied.length > limit) throw new Error("request too large");
    return Buffer.from(supplied);
  }
  if (process.stdin.isTTY) throw new Error("artifact bytes required");
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk); size += bytes.length;
    if (size > limit) { process.stdin.destroy(); throw new Error("request too large"); }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size);
}

export async function runPrivateAgent(root: string, argv: readonly string[], io: { out(text: string): void },
  agent: (input: unknown, root: string) => Promise<unknown>, stdin?: Buffer): Promise<number> {
  if (argv.length !== 3) { io.out(`${JSON.stringify({ ok: false, refusal: { code: "invalid-arguments", message: "Invalid private v0 request.", nextStep: "Use the private v0 agent protocol." } })}\n`); return 2; }
  let input: unknown;
  try { input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readArtifactInput(4 * 1024 * 1024, stdin))); }
  catch { io.out(`${JSON.stringify({ ok: false, refusal: { code: "invalid-arguments", message: "Invalid private v0 request.", nextStep: "Send bounded UTF-8 JSON to the private v0 agent." } })}\n`); return 2; }
  const result = await agent(input, root);
  io.out(`${JSON.stringify(result)}\n`); return 0;
}
