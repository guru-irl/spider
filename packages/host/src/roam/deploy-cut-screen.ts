import { dirname, isAbsolute, resolve as resolvePath } from "node:path";
import { ProcessTerminal, TuiAltScreen } from "@earendil-works/pi-tui";
import { DecisionScreen, type DecisionView } from "../../../ui/src/decisions/decision-screen";
import { canonicalJson, type IO } from "@spider/roam/deploy-wire";
import { privateBytes, publishEvidence } from "@spider/roam/fleet-observe";
import { CUT_REQUEST_LIMIT, encodePlanAnswer, parseCutRequest, type CutBinding } from "@spider/roam/deploy-cut-decision";

export type CutScreenControls = {closed:Promise<void>;setViewport(height:()=>number,redraw:()=>void):void};
export type CutScreenFiles = {request:string;answer:string;current():CutBinding|Promise<CutBinding>};
export type CutScreenPorts = {
  // The binding must prove this is an independent local Mac terminal using
  // the saved CLI, and resolve the current run's recorded challenge only.
  terminal():boolean;
  now():number;
  resolve(root:string,id:string):CutScreenFiles|Promise<CutScreenFiles>;
  show(screen:DecisionScreen,controls:CutScreenControls):Promise<void>;
};
export function isMacTerminal():boolean {return process.platform === "darwin" && !!process.stdin.isTTY && !!process.stdout.isTTY;}
export async function showCutScreen(screen:DecisionScreen,controls:CutScreenControls):Promise<void> {
  const terminal = new ProcessTerminal(), tui = new TuiAltScreen(terminal);
  controls.setViewport(() => terminal.rows,() => tui.requestRender());
  tui.setLayoutRoot(screen);
  tui.setFocus(screen);
  try {tui.start(); await controls.closed;} finally {tui.stop();}
}
const decline = "Decline";
const approve = "Approve exact plan";
export function createApprovePlan(p:CutScreenPorts):(root:string,id:string,io:IO)=>Promise<number> {
  return async (root,id,io) => {
    if (!p.terminal()) {io.err("An independent terminal is required.\n"); return 1;}
    try {
      if (!isAbsolute(root) || resolvePath(root) !== root || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) throw Error("invalid-input");
      const files = await p.resolve(root,id);
      if (!isAbsolute(files.request) || resolvePath(files.request) !== files.request ||
          !isAbsolute(files.answer) || resolvePath(files.answer) !== files.answer ||
          dirname(files.request) !== dirname(files.answer) || files.request === files.answer) throw Error("invalid-input");
      const request = privateBytes(files.request,CUT_REQUEST_LIMIT), cut = parseCutRequest(request);
      const verify = async () => {
        const current = await files.current(), now = p.now();
        if (!privateBytes(files.request,CUT_REQUEST_LIMIT).equals(request) || canonicalJson(current) !== canonicalJson(cut.binding) ||
            !Number.isSafeInteger(now) || now < current.windowStart || now >= current.expires) throw Error("stale-decision");
      };
      await verify();
      const state:{saved:null|"approve"|"decline";closed:boolean;pending?:Promise<void>} = {saved:null,closed:false};
      let height = () => 24, redraw = () => {};
      let finish:() => void = () => {};
      const finished = new Promise<void>(resolve => {finish = resolve;});
      const b = cut.binding, scope = b.scopeDocument;
      const machines = scope.machines.map(m => `Site: ${m.id}\nCore: ${m.core}\nOld build: ${m.build}\nHelper: ${scope.helper[m.id].sha256} (${scope.helper[m.id].platform}/${scope.helper[m.id].arch} ${scope.helper[m.id].nodePath}, native: ${scope.helper[m.id].nativeFrom})`).join("\n");
      const row:DecisionView = {
        id:"D1", title:"Approve Ledger conversion", revision:b.revision, seenRevision:0, multiSelect:false,
        why:`Cohort: ${b.cohort}\nPlan digest: ${b.plan}\nScope digest: ${b.scope}\nRelease: ${b.release}\nBackup proof: ${b.backup}\nHolds: 0\nExpires: ${new Date(b.expires).toISOString()}\nConversion is irreversible after the first apply intent.\nEnvironment: ${scope.environment}\nHelper manifest: ${scope.helperManifestSha256}\n${machines}\nCommand: ${scope.command}\nPolicy: ${scope.policy}\nSuccessor: ${scope.successor ?? "none"}\nSaved session: ${scope.controller}\nRouter: ${scope.router}`,
        question:"Approve this exact repeated plan?",
        options:[{label:decline,effect:"Do not authorize the conversion."},{label:approve,effect:"Authorize the irreversible conversion of this exact plan."}],
      };
      const screen = new DecisionScreen({
        height:() => height(), theme:{fg:(_token,s) => s,bg:(_token,s) => s,bold:s => s,glyph:""},
        projectPath:"Ledger",sessionName:"Plan approval", drafts:new Map(), initialId:"D1",
        readOpen:() => state.saved || state.closed ? [] : [row],
        markSeen() {}, takeWithdrawal:() => undefined, requestRender:() => redraw(),
        close() {state.closed = true; finish();}, renderMarkdown:(text) => text.split("\n"),
        submit(draft) {
          if (state.pending || draft.id !== "D1" || draft.revision !== b.revision || draft.answer.kind !== "options" || draft.answer.labels.length !== 1 ||
              (draft.answer.labels[0] !== approve && draft.answer.labels[0] !== decline)) throw Error("invalid-answer");
          const choice = draft.answer.labels[0] === approve ? "approve" : "decline";
          state.pending = (async () => {
            try {
              await verify();
              if (state.closed) return;
              publishEvidence(files.answer,encodePlanAnswer(request,choice));
              state.saved = choice;
            } finally {finish();}
          })().catch(() => {});
        },
      });
      const controls:CutScreenControls = {closed:finished,setViewport(h,r) {height = h; redraw = r;}};
      try {await p.show(screen,controls); if (state.pending) await state.pending;} finally {state.closed = true; screen.dispose();}
      return state.saved === "approve" ? 0 : 1;
    } catch {io.err("Plan approval was not recorded.\n"); return 1;}
  };
}
