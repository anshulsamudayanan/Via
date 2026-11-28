"use client";

import { Card, Select } from "@via/ui";
import { useState } from "react";

import { ActivityList } from "@/components/activity-list";
import { useApi } from "@/components/api-context";
import { PageHeader } from "@/components/app-shell";
import { type ActivityKind, KIND_LABEL } from "@/lib/activity";
import { useAsync } from "@/lib/use-async";

const KINDS = Object.keys(KIND_LABEL) as ActivityKind[];

export default function ActivityPage() {
  const client = useApi();
  const [kind, setKind] = useState<ActivityKind | "">("");
  const [projectId, setProjectId] = useState("");
  const projects = useAsync((s) => client.projects.list({ status: "all", sort: "name", limit: 100 }, s), [client]);
  return (
    <>
      <PageHeader title="Activity" description="Changes in projects you can access, and your own account events." />
      <div className="mb-5 flex flex-wrap items-center gap-2">
        <Select aria-label="Event type" className="w-auto" value={kind} onChange={(e) => setKind(e.target.value as ActivityKind | "")}>
          <option value="">All events</option>
          {KINDS.map((k) => (
            <option key={k} value={k}>{KIND_LABEL[k]}</option>
          ))}
        </Select>
        <Select aria-label="Project" className="w-auto max-w-56" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
          <option value="">All projects</option>
          {(projects.data?.items ?? []).map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </Select>
      </div>
      <Card className="p-6">
        <ActivityList key={projectId} projectId={projectId || undefined} pageSize={30} timeline kind={kind} />
      </Card>
    </>
  );
}
