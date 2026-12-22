"use client";

import { ApiError } from "@via/api-client";
import type { DesignDetail, Project, Revision } from "@via/types";
import { Button, cn, EmptyState, ErrorState, Spinner } from "@via/ui";
import { FolderX } from "lucide-react";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { type ReactNode, useEffect, useMemo, useState } from "react";

import { useApi } from "@/components/api-context";
import { errorMessage } from "@/lib/errors";
import { loadStudioBoard, type StudioBoard } from "@/lib/pcb/board-loader";
import { StudioController } from "@/lib/studio/controller";
import { clampPanel, loadPanels, loadPrefs, PANEL_LIMITS, savePanels, savePrefs } from "@/lib/studio/preferences";
import { useAsync } from "@/lib/use-async";

import { BottomPanel } from "./bottom-panel";
import { BrowserPanel } from "./browser-panel";
import { StudioCanvas } from "./canvas";
import { StudioContext } from "./context";
import { Inspector } from "./inspector";
import { Resizer } from "./parts";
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
  const back = `/projects/${projectId}/designs/${designId}${revisionId ? `?revision=${revisionId}` : ""}`;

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
  // useAsync keeps the previous design while another loads; don't show it under the new address.
  if (!design.data || !project.data || design.data.id !== designId) return <Centred><Spinner label="Opening Studio" /></Centred>;
  const revision = revisionId ? design.data.revisions.find((r) => r.id === revisionId) : design.data.current_revision;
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
  return <BoardGate key={revision.id} project={project.data} design={design.data} revision={revision} back={back} />;
}

const Centred = ({ children }: { children: ReactNode }) => <main id="main" className="flex h-dvh items-center justify-center bg-background p-6">{children}</main>;

interface OpenProps {
  project: Project;
  design: DesignDetail;
  revision: Revision;
  back: string;
}

function BoardGate(props: OpenProps) {
  const client = useApi();
  const { design, revision } = props;
  const board = useAsync((s) => loadStudioBoard(client, design.id, revision.id, s), [client, design.id, revision.id]);
  useEffect(() => () => board.data?.dispose(), [board.data]);
  if (board.error) {
    return (
      <Centred>
        <ErrorState title="Couldn't load the board" description={errorMessage(board.error)} action={<Button size="sm" onClick={board.reload}>Retry</Button>} />
      </Centred>
    );
  }
  if (!board.data) return <Centred><Spinner label="Loading the board" /></Centred>;
  return <Workspace {...props} board={board.data} />;
}

function Workspace({ project, design, revision, back, board }: OpenProps & { board: StudioBoard }) {
  const [controller] = useState(() => new StudioController(board, loadPrefs(), savePrefs));
  const [panels, setPanels] = useState(() => loadPanels(window.matchMedia("(max-width: 1023px)").matches));
  const [help, setHelp] = useState(false);
  const value = useMemo(() => ({ controller, project, design, revision }), [controller, project, design, revision]);

  useShortcuts(controller, () => setHelp(true));
  useEffect(() => {
    const before = document.title;
    const title = `${design.name} · Studio · VIA`;
    document.title = title;
    return () => {
      if (document.title === title) document.title = before; // unless the next page has set its own
    };
  }, [design.name]);

  const update = (p: Partial<typeof panels>) => {
    const next = { ...panels, ...p };
    setPanels(next);
    savePanels(next);
  };
  const resizer = (key: keyof typeof PANEL_LIMITS, axis: "x" | "y", label: string, invert = false) => (
    <Resizer axis={axis} label={label} invert={invert} value={panels[key]} min={PANEL_LIMITS[key][0]} max={PANEL_LIMITS[key][1]} onChange={(v) => update({ [key]: clampPanel(key, v) })} />
  );
  // Side panels sit beside the board on a wide screen and over it on a narrow one.
  const side = "min-h-0 shrink-0 overflow-hidden bg-background max-md:absolute max-md:inset-y-0 max-md:z-20 max-md:max-w-[85vw]";
  return (
    <StudioContext.Provider value={value}>
      <main id="main" className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">
        <Toolbar panels={panels} onToggle={(p) => update({ [p]: !panels[p] })} backHref={back} help={help} setHelp={setHelp} />
        <div className="relative flex min-h-0 flex-1">
          {panels.left ? (
            <>
              <aside aria-label="Browser" className={cn(side, "max-md:left-0 max-md:border-r max-md:border-border")} style={{ width: panels.leftSize }}><BrowserPanel /></aside>
              {resizer("leftSize", "x", "Resize the browser panel")}
            </>
          ) : null}
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="min-h-0 flex-1"><StudioCanvas designName={design.name} /></div>
            {panels.bottom ? (
              <>
                {resizer("bottomSize", "y", "Resize the messages panel", true)}
                <div className="max-h-[50%] shrink-0 max-md:border-t max-md:border-border" style={{ height: panels.bottomSize }}><BottomPanel designHref={back} /></div>
              </>
            ) : null}
          </div>
          {panels.right ? (
            <>
              {resizer("rightSize", "x", "Resize the properties panel", true)}
              <aside aria-label="Properties panel" className={cn(side, "max-md:right-0 max-md:border-l max-md:border-border")} style={{ width: panels.rightSize }}><Inspector /></aside>
            </>
          ) : null}
        </div>
        <StatusBar />
      </main>
    </StudioContext.Provider>
  );
}
