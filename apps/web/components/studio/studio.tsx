"use client";

import { ApiError, type ViaClient } from "@via/api-client";
import type { ChangeSet, DesignDetail, DesignDraft, Project, Revision } from "@via/types";
import { Button, cn, EmptyState, ErrorState, Spinner, useToast } from "@via/ui";
import { FolderX } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import { useApi } from "@/components/api-context";
import { errorMessage } from "@/lib/errors";
import { loadStudioBoard, type StudioBoard } from "@/lib/pcb/board-loader";
import { Assistant } from "@/lib/studio/assistant";
import { Checks } from "@/lib/studio/checks";
import { StudioController, type View } from "@/lib/studio/controller";
import { DraftSync } from "@/lib/studio/draft-sync";
import { clampPanel, loadPanels, loadPrefs, PANEL_LIMITS, type PanelPrefs, savePanels, savePrefs } from "@/lib/studio/preferences";
import { Proposals } from "@/lib/studio/proposals";
import { useAsync } from "@/lib/use-async";

import { BottomPanel } from "./bottom-panel";
import { BrowserPanel } from "./browser-panel";
import { StudioCanvas } from "./canvas";
import { StudioContext } from "./context";
import { DrawOptions } from "./draw-options";
import { Notices } from "./notices";
import { Resizer } from "./parts";
import { PreviewBar } from "./preview-bar";
import { RouteOptions } from "./route-options";
import { SidePanel } from "./side-panel";
import { StatusBar } from "./status-bar";
import { Toolbar } from "./toolbar";
import { useShortcuts } from "./use-shortcuts";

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
  const openCurrent = () => {
    design.reload();
    if (revisionId) router.replace(`${page}/studio`);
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
  return <BoardGate key={shown.id} project={project.data} design={shown} revision={revision} back={back} openCurrent={openCurrent} />;
}

const POLL_MS = 1000;
const RESULTS_PX = 240;

/** Has VIA read a revision's file again. If that doesn't work, the board opens as the older version of VIA has read it. */
async function readAgain(client: ViaClient, id: string, signal: AbortSignal): Promise<void> {
  try {
    let { status } = await client.revisions.reimport(id);
    while (status === "pending" || status === "processing") {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      signal.throwIfAborted();
      ({ status } = await client.revisions.get(id, signal));
    }
  } catch (err) {
    if (signal.aborted) throw err;
  }
}

const Centred = ({ children }: { children: ReactNode }) => <main id="main" className="flex h-dvh items-center justify-center bg-background p-6">{children}</main>;

interface OpenProps {
  project: Project;
  design: DesignDetail;
  revision: Revision;
  back: string;
  openCurrent: () => void;
}

interface Opened {
  revision: Revision;
  board: StudioBoard;
  /** The person's unsaved edits to it. Null for people who can't edit the project. */
  draft: DesignDraft | null;
  /** What they were looking at when they came from another revision. */
  from: View | null;
}

/** What a person should know about the zones of a board that was saved. Nothing when all is as they would expect. */
function aboutZones(zones: ChangeSet["result"]["zones"]): string | null {
  if (!zones) return null;
  if (!zones.filled) return zones.message;
  return zones.rules === "defaults" ? "KiCad filled the zones with its default clearances, because the board came without its project." : null;
}

/** Loads a revision with the person's unsaved edits. The one on screen stays until the next is there. */
function BoardGate(props: OpenProps) {
  const client = useApi();
  const { push } = useToast();
  const { project, design, revision } = props;
  const shown = useRef<StudioController | null>(null);
  const saved = useRef<{ from: string; zones: ChangeSet["result"]["zones"] } | null>(null);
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
      const about = aboutZones(saved.current.zones);
      push({ title: `Saved as r${revision.revision_number}`, tone: "success", ...(about ? { description: about, duration: 0 } : {}) });
    }
    saved.current = null;
    return { revision, board: board.value, draft: draft.value, from: shown.current?.view() ?? null };
  }, [client, design.id, revision.id, editor]);
  useEffect(() => () => opened.data?.board.dispose(), [opened.data]);
  const onShow = useCallback((c: StudioController) => {
    shown.current = c;
  }, []);
  if (opened.error) {
    return (
      <Centred>
        <ErrorState title="Couldn't load the board" description={errorMessage(opened.error)} action={<Button size="sm" onClick={opened.reload}>Retry</Button>} />
      </Centred>
    );
  }
  if (!opened.data) return <Centred><Spinner label="Loading the board" /></Centred>;
  const onSaved: WorkspaceProps["onSaved"] = (_, zones) => {
    saved.current = { from: revision.id, zones };
    props.openCurrent();
  };
  return <Workspace key={opened.data.revision.id} {...props} {...opened.data} next={revision} onShow={onShow} onSaved={onSaved} />;
}

/** Why a board can only be looked at, or null when it can be edited. */
function whyReadOnly({ project, design, revision }: OpenProps, board: StudioBoard): string | null {
  if (project.my_role === "viewer") return "You can view this project, but not edit it.";
  if (project.archived_at) return "This project is archived.";
  if (revision.id !== design.current_revision?.id) return "Only the current revision can be edited.";
  if (!board.scene.stableIds) return "An older version of VIA has read this file, and reading it again didn't work. Upload the board again to edit it.";
  return null;
}

/** The panel under the board with a tab open, and with room for a list and what is open of it. */
const results = (tab: PanelPrefs["results"], was: PanelPrefs) => ({ bottom: true, results: tab, bottomSize: Math.max(was.bottomSize, RESULTS_PX) });

interface WorkspaceProps extends OpenProps, Opened {
  /** The revision that was asked for. Another one than `revision` while that is still loading. */
  next: Revision;
  onShow: (c: StudioController) => void;
  onSaved: (revisionId: string, zones: ChangeSet["result"]["zones"]) => void;
}

function Workspace({ next, onShow, onSaved, ...props }: WorkspaceProps) {
  const { project, design, revision, back, board, draft, from, openCurrent } = props;
  const client = useApi();
  const { push, dismiss } = useToast();
  /** The fingerprint of a finding somebody comes for, from the design's page. */
  const finding = useSearchParams().get("finding");
  const [{ controller, sync, checks, proposals, assistant }] = useState(() => {
    const controller = new StudioController(board, loadPrefs(), savePrefs, from);
    const sync = draft && new DraftSync(client, design.id, revision.id, controller, draft, onSaved);
    const about = [client, design.id, revision.id, controller, sync] as const;
    const checks = new Checks(...about, finding);
    const proposals = new Proposals(...about);
    return { controller, sync, checks, proposals, assistant: new Assistant(...about, checks, proposals) };
  });
  const [panels, setPanels] = useState<PanelPrefs>(() => {
    const last = loadPanels(window.matchMedia("(max-width: 1023px)").matches);
    return finding ? { ...last, ...results("checks", last) } : last;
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
  const value = { controller, sync, checks, proposals, assistant, readOnly, others: draft?.others ?? [], project, design, revision, openCurrent, showResults, showAside };

  useEffect(() => onShow(controller), [onShow, controller]);
  const notice = useRef<number | null>(null);
  useEffect(() => controller.editor.onNotice((title) => {
    if (notice.current !== null) dismiss(notice.current); // it was about what was done before
    notice.current = push({ title });
  }), [controller, push, dismiss]);
  useEffect(() => controller.setEditable(readOnly === null && !leaving && !sync?.state.saving), [controller, sync, readOnly, leaving]);
  useEffect(() => sync?.start(), [sync]);
  useEffect(() => checks.start(), [checks]);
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
                <div className="max-h-[50%] shrink-0 max-md:border-t max-md:border-border" style={{ height: panels.bottomSize }}><BottomPanel designHref={back} tab={panels.results} onTab={(results) => update({ results })} /></div>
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
