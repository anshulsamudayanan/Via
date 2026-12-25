"use client";

import { ApiError } from "@via/api-client";
import type { ChangeSet, DesignDetail, DesignDraft, Project, Revision } from "@via/types";
import { Button, cn, EmptyState, ErrorState, Spinner, useToast } from "@via/ui";
import { FolderX } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { useApi } from "@/components/api-context";
import { useSession } from "@/components/session";
import { errorMessage } from "@/lib/errors";
import { loadStudioBoard, type StudioBoard } from "@/lib/pcb/board-loader";
import { Assistant } from "@/lib/studio/assistant";
import { Checks } from "@/lib/studio/checks";
import { Comparison } from "@/lib/studio/comparison";
import { StudioController, type View } from "@/lib/studio/controller";
import { DraftSync } from "@/lib/studio/draft-sync";
import { Leftovers } from "@/lib/studio/leftovers";
import { clampPanel, loadPanels, loadPrefs, PANEL_LIMITS, type PanelPrefs, savePanels, savePrefs } from "@/lib/studio/preferences";
import { Proposals } from "@/lib/studio/proposals";
import { UnsentEdits } from "@/lib/studio/unsent";
import { cantWrite, kicadSays, POLL_MS, readAgain } from "@/lib/revisions";
import { useAsync } from "@/lib/use-async";

import { BottomPanel } from "./bottom-panel";
import { BrowserPanel } from "./browser-panel";
import { StudioCanvas } from "./canvas";
import { ComparisonBar } from "./comparison-bar";
import { StudioContext, type StudioValue } from "./context";
import { DrawOptions } from "./draw-options";
import { Notices } from "./notices";
import { Resizer } from "./parts";
import { PreviewBar } from "./preview-bar";
import { RouteOptions } from "./route-options";
import { SidePanel } from "./side-panel";
import { StatusBar } from "./status-bar";
import { Toolbar } from "./toolbar";
import { enter, useShortcuts } from "./use-shortcuts";

/** Loads the design and its parsed board, then opens the workspace. */
export function Studio() {
  const client = useApi();
  const { projectId, designId } = useParams<{ projectId: string; designId: string }>();
  const revisionId = useSearchParams().get("revision") ?? undefined;
  const project = useAsync((s) => client.projects.get(projectId, s), [client, projectId]);
  const design = useAsync((s) => client.designs.get(designId, s), [client, designId]);
  const router = useRouter();
  const page = `/projects/${projectId}/designs/${designId}`;
  const back = `${page}${revisionId ? `?revision=${revisionId}` : ""}`;
  const openCurrent = (now?: Revision) => {
    if (now && design.data) design.setData({ ...design.data, current_revision: now });
    design.reload();
    if (revisionId) router.replace(`${page}/studio`);
  };
  const onRevision = (now: Revision) => {
    const { data } = design;
    const renewed = (r: Revision) => (r.id === now.id ? now : r);
    if (data) design.setData({ ...data, revisions: data.revisions.map(renewed), current_revision: data.current_revision && renewed(data.current_revision) });
  };

  // useAsync keeps the previous design while another loads; don't show it under the new address.
  const shown = design.data?.id === designId ? design.data : undefined;
  const revision = revisionId ? shown?.revisions.find((r) => r.id === revisionId) : shown?.current_revision;
  // Somebody has opened it that an older version of VIA had read.
  const reading = revision?.status === "pending" || revision?.status === "processing";
  const { reload } = design;
  useEffect(() => {
    const timer = reading && setInterval(reload, POLL_MS);
    return () => void (timer && clearInterval(timer));
  }, [reading, reload]);

  const error = design.error ?? project.error;
  if (error) {
    const missing = error instanceof ApiError && (error.status === 404 || error.status === 422);
    return (
      <Centred>
        {missing ? (
          <EmptyState
            icon={<FolderX />}
            title="Design not found"
            description="It may have been deleted, or you don't have access to it."
            action={<Button asChild size="sm"><Link href="/projects">Back to projects</Link></Button>}
          />
        ) : (
          <ErrorState title="Couldn't open this design" description={errorMessage(error)} action={<Button size="sm" onClick={() => { design.reload(); project.reload(); }}>Retry</Button>} />
        )}
      </Centred>
    );
  }
  if (!shown || !project.data) return <Centred><Spinner label="Opening Studio" /></Centred>;
  if (reading) return <Centred><Spinner label="VIA is reading the board" /></Centred>;
  if (!revision || revision.status !== "ready") {
    return (
      <Centred>
        <EmptyState
          title="No parsed board to open"
          description="Studio opens a revision once VIA has read it. Upload a board that parses successfully, then open Studio again."
          action={<Button asChild size="sm"><Link href={back}>Back to the design</Link></Button>}
        />
      </Centred>
    );
  }
  return <BoardGate key={shown.id} project={project.data} design={shown} revision={revision} back={back} openCurrent={openCurrent} onRevision={onRevision} />;
}

const RESULTS_PX = 240;

const Centred = ({ children }: { children: ReactNode }) => <main id="main" className="flex h-dvh items-center justify-center bg-background p-6">{children}</main>;

interface OpenProps extends Pick<StudioValue, "openCurrent" | "onRevision"> {
  project: Project;
  design: DesignDetail;
  revision: Revision;
  back: string;
}

interface Opened {
  revision: Revision;
  board: StudioBoard;
  /** The person's unsaved edits to it. Null for people who can't edit the project. */
  draft: DesignDraft | null;
  /** What they were looking at when they came from another revision. */
  from: View | null;
}

/** What a person should know about a board that was saved. `well`: there is nothing that they have to do about it. */
function aboutSaved({ zones, kicad }: ChangeSet["result"]): { text: string; well: boolean } {
  const filled = !zones ? null : !zones.filled ? zones.message : zones.rules === "defaults" ? "KiCad filled the zones with its default clearances, because the board came without its project." : null;
  const says = kicad && kicadSays(kicad);
  const read = says && (says.ok ? `KiCad ${kicad.version} opens it and counts the same as VIA.` : says.text);
  return { text: [filled, read].filter(Boolean).join(" "), well: !filled && says?.ok !== false };
}

/** Loads a revision with the person's unsaved edits. The one on screen stays until the next is there. */
function BoardGate(props: OpenProps) {
  const client = useApi();
  const { push } = useToast();
  const { project, design, revision } = props;
  const shown = useRef<Shown | null>(null);
  const saved = useRef<{ from: string; result: ChangeSet["result"] } | null>(null);
  const converted = useRef<string | null>(null);
  const editor = project.my_role !== "viewer" && !project.archived_at;
  const opened = useAsync(async (signal): Promise<Opened> => {
    if (editor && revision.outdated) await readAgain(client, revision.id, signal);
    const [board, draft] = await Promise.allSettled([
      loadStudioBoard(client, design.id, revision.id, signal),
      editor ? client.drafts.get(design.id, revision.id, signal) : null,
    ]);
    if (board.status === "rejected") throw board.reason;
    if (draft.status === "rejected") {
      board.value.dispose();
      throw draft.reason;
    }
    if (saved.current && saved.current.from !== revision.id) {
      const { text, well } = aboutSaved(saved.current.result);
      push({
        title: `Saved as r${revision.revision_number}`, tone: "success", description: text, duration: well ? undefined : 0,
        action: <button type="button" onClick={() => shown.current?.showResults("versions")} className="text-accent hover:underline">Name this version</button>,
      });
    }
    saved.current = null;
    if (converted.current === revision.id) {
      push({
        title: `Converted to KiCad as r${revision.revision_number}`, tone: "success", description: "You can edit the board now.", duration: 0,
        action: <button type="button" onClick={() => shown.current?.showResults("versions")} className="text-accent hover:underline">What is different</button>,
      });
    }
    converted.current = null;
    return { revision, board: board.value, draft: draft.value, from: shown.current?.controller.view() ?? null };
  }, [client, design.id, revision.id, editor]);
  useEffect(() => () => opened.data?.board.dispose(), [opened.data]);
  const onShow = useCallback((what: Shown) => {
    shown.current = what;
  }, []);
  if (opened.error) {
    return (
      <Centred>
        <ErrorState title="Couldn't load the board" description={errorMessage(opened.error)} action={<Button size="sm" onClick={opened.reload}>Retry</Button>} />
      </Centred>
    );
  }
  if (!opened.data) return <Centred><Spinner label="Loading the board" /></Centred>;
  const onSaved: WorkspaceProps["onSaved"] = (_, result) => {
    saved.current = { from: revision.id, result };
    props.openCurrent();
  };
  const onConverted: WorkspaceProps["onConverted"] = (made) => {
    converted.current = made.id;
    props.openCurrent(made);
  };
  const { id } = opened.data.revision;
  const now = design.revisions.find((r) => r.id === id) ?? opened.data.revision; // it may have a name since
  return <Workspace key={id} {...props} {...opened.data} revision={now} next={revision} onShow={onShow} onSaved={onSaved} onConverted={onConverted} />;
}

/** Why a board can only be looked at, or null when it can be edited. */
function whyReadOnly({ project, design, revision }: OpenProps, board: StudioBoard): string | null {
  if (project.my_role === "viewer") return "You can view this project, but not edit it.";
  if (project.archived_at) return "This project is archived.";
  const cant = cantWrite(revision);
  if (cant) return cant;
  if (revision.id !== design.current_revision?.id) return "Only the current revision can be edited.";
  if (!board.scene.stableIds) return "An older version of VIA has read this file, and reading it again didn't work. Upload the board again to edit it.";
  return null;
}

/** The panel under the board with a tab open, and with room for a list and what is open of it. */
const results = (tab: PanelPrefs["results"], was: PanelPrefs) => ({ bottom: true, results: tab, bottomSize: Math.max(was.bottomSize, RESULTS_PX) });

/** The workspace that is on the screen. */
type Shown = Pick<StudioValue, "controller" | "showResults">;

interface WorkspaceProps extends OpenProps, Opened, Pick<StudioValue, "onConverted"> {
  /** The revision that was asked for. Another one than `revision` while that is still loading. */
  next: Revision;
  onShow: (what: Shown) => void;
  onSaved: (revisionId: string, result: ChangeSet["result"]) => void;
}

function Workspace({ next, onShow, onSaved, onConverted, ...props }: WorkspaceProps) {
  const { project, design, revision, back, board, draft, from, openCurrent, onRevision } = props;
  const client = useApi();
  const { push, dismiss } = useToast();
  /** The fingerprint of a finding somebody comes for, from the design's page. */
  const params = useSearchParams();
  const finding = params.get("finding");
  /** The revision to compare the board with, for somebody who has just opened Studio. */
  const other = from ? undefined : design.revisions.find((r) => r.id === params.get("compare") && r.status === "ready");
  const { me } = useSession();
  const [{ controller, sync, checks, proposals, assistant, comparison, leftovers }] = useState(() => {
    const controller = new StudioController(board, loadPrefs(), savePrefs, from);
    const unsent = new UnsentEdits(me.user.id, design.id);
    const sync = draft && new DraftSync(client, design.id, revision.id, controller, draft, onSaved, revision.id === design.current_revision?.id ? unsent : undefined);
    const leftovers = new Leftovers(client, design.id, revision, design.revisions, controller, sync, unsent, draft?.others ?? []);
    const about = [client, design.id, revision.id, controller, sync] as const;
    const checks = new Checks(...about, finding);
    const proposals = new Proposals(...about);
    const comparison = new Comparison(client, design.id, revision, controller, sync !== null, other);
    return { controller, sync, checks, proposals, assistant: new Assistant(client, design.id, revision.id, controller, revision.writable ? sync : null, checks, proposals), comparison, leftovers };
  });
  const [panels, setPanels] = useState<PanelPrefs>(() => {
    const last = loadPanels(window.matchMedia("(max-width: 1023px)").matches);
    return finding ? { ...last, ...results("checks", last) } : other ? { ...last, ...results("versions", last) } : last;
  });
  const [help, setHelp] = useState(false);
  const leaving = next.id !== revision.id;
  const readOnly = whyReadOnly({ ...props, revision: next }, board);
  const update = useCallback((patch: Partial<PanelPrefs> | ((was: PanelPrefs) => Partial<PanelPrefs>)) => {
    setPanels((was) => {
      const now = { ...was, ...(typeof patch === "function" ? patch(was) : patch) };
      savePanels(now);
      return now;
    });
  }, [setPanels]);
  const showResults = useCallback((tab: PanelPrefs["results"]) => update((was) => results(tab, was)), [update]);
  const showAside = useCallback((aside: PanelPrefs["aside"]) => update({ right: true, aside }), [update]);
  const find = useCallback(() => {
    flushSync(() => update({ left: true, browse: "parts" }));
    enter('[aria-label="Filter components"]');
  }, [update]);
  const value = { controller, sync, checks, proposals, assistant, comparison, readOnly, leftovers, project, design, revision, openCurrent, onRevision, onConverted, find, showResults, showAside };

  useEffect(() => onShow({ controller, showResults }), [onShow, controller, showResults]);
  const notice = useRef<number | null>(null);
  useEffect(() => controller.editor.onNotice((title) => {
    if (notice.current !== null) dismiss(notice.current); // it was about what was done before
    notice.current = push({ title });
  }), [controller, push, dismiss]);
  useEffect(() => controller.setEditable(readOnly === null && !leaving && !sync?.state.saving), [controller, sync, readOnly, leaving]);
  useEffect(() => sync?.start(), [sync]);
  useEffect(() => checks.start(), [checks]);
  useEffect(() => comparison.start(), [comparison]);
  useShortcuts(value, setHelp);
  useEffect(() => {
    const before = document.title;
    const title = `${design.name} · Studio · VIA`;
    document.title = title;
    return () => {
      if (document.title === title) document.title = before; // unless the next page has set its own
    };
  }, [design.name]);

  const resizer = (key: keyof typeof PANEL_LIMITS, axis: "x" | "y", label: string, invert = false) => (
    <Resizer axis={axis} label={label} invert={invert} value={panels[key]} min={PANEL_LIMITS[key][0]} max={PANEL_LIMITS[key][1]} onChange={(v) => update({ [key]: clampPanel(key, v) })} />
  );
  // Side panels sit beside the board on a wide screen and over it on a narrow one.
  const side = "min-h-0 shrink-0 overflow-hidden bg-background max-md:absolute max-md:inset-y-0 max-md:z-20 max-md:max-w-[85vw]";
  return (
    <StudioContext.Provider value={value}>
      <main id="main" data-studio="" className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">
        <Toolbar panels={panels} onToggle={(p) => update({ [p]: !panels[p] })} backHref={back} help={help} setHelp={setHelp} loading={leaving} />
        <RouteOptions />
        <DrawOptions />
        <PreviewBar />
        <ComparisonBar />
        <Notices />
        <div className="relative flex min-h-0 flex-1">
          {panels.left ? (
            <>
              <aside aria-label="Browser" className={cn(side, "max-md:left-0 max-md:border-r max-md:border-border")} style={{ width: panels.leftSize }}><BrowserPanel tab={panels.browse} onTab={(browse) => update({ browse })} /></aside>
              {resizer("leftSize", "x", "Resize the browser panel")}
            </>
          ) : null}
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="min-h-0 flex-1"><StudioCanvas designName={design.name} /></div>
            {panels.bottom ? (
              <>
                {resizer("bottomSize", "y", "Resize the messages panel", true)}
                <div className="max-h-[50%] shrink-0 max-md:border-t max-md:border-border" style={{ height: panels.bottomSize }}><BottomPanel tab={panels.results} onTab={(results) => update({ results })} /></div>
              </>
            ) : null}
          </div>
          {panels.right ? (
            <>
              {resizer("rightSize", "x", "Resize the properties panel", true)}
              <aside aria-label="Properties panel" className={cn(side, "max-md:right-0 max-md:border-l max-md:border-border")} style={{ width: panels.rightSize }}><SidePanel tab={panels.aside} onTab={(aside) => update({ aside })} /></aside>
            </>
          ) : null}
        </div>
        <StatusBar />
      </main>
    </StudioContext.Provider>
  );
}
