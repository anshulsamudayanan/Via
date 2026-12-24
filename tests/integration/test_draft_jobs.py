"""What Studio asks about a board with unsaved edits: checks, proposals and explanations.

The jobs run inline with the real exporter, parser, checks and optimizer. KiCad is the stand-in of ``fake_eda``, and
the model a ``ScriptedProvider`` whose answers are made from what VIA really sent.
"""

from __future__ import annotations

import json
import uuid

import pytest

from tests.engineering.synthetic import Board
from tests.engineering.test_zone_fill import archive
from tests.integration.conftest import register
from tests.integration.test_drafts_api import Studio, edit, thing
from tests.integration.test_intelligence_api import ctx_of, use_provider  # noqa: F401  (a fixture)
from tests.integration.test_zone_filling import upload
from via_api import ratelimit
from via_pcb.adapters.kicad import KiCadAdapter

BOX = [(1.0, 1.0), (39.0, 1.0), (39.0, 29.0), (1.0, 29.0)]
OLD = [(2.0, 2.0), (38.0, 2.0), (38.0, 28.0), (2.0, 28.0)]


def board() -> bytes:
    """R1 and R2 are connected by a track. C1 is far from U1, the only part it connects to, by VCC and GND: neither is
    routed, as the GND zone is on the back. There are no clearances in the file."""
    b = Board().footprint("R1", 5, 5, [{"net": "A"}], props={"Value": "10k"}).footprint("R2", 15, 5, [{"net": "A"}])
    b.track((5, 5), (15, 5), 0.25, "A").zone("GND", "B.Cu", BOX, OLD)
    b.footprint("U1", 30, 22, [{"num": "1", "net": "VCC", "at": (-1, 0)}, {"num": "2", "net": "GND", "at": (1, 0)}])
    b.footprint("C1", 6, 24, [{"num": "1", "net": "VCC", "at": (-1, 0)}, {"num": "2", "net": "GND", "at": (1, 0)}])
    return b.bytes()


@pytest.fixture
def setup(client, fake_eda):
    register(client, "checks@example.com")
    project = client.post("/api/v1/projects", json={"name": "Checks"}).json()
    imported = client.post("/api/v1/pcb/import", data={"project_id": project["id"]},
                           files={"file": ("c.kicad_pcb", board(), "application/octet-stream")}).json()  # fmt: skip
    design = imported["design"]["id"]
    norm = client.get(f"/api/v1/pcb/{design}/normalized").json()
    parts = {c["reference"]: c for c in norm["components"]} | {"track": norm["tracks"][0]}
    return Studio(client, design, imported["revision"]["id"]), parts, project["id"], *fake_eda


def ask(studio: Studio, what: str, **extra):
    """Start a job for the board as it is on the screen, and its answer."""
    body = {"revision_id": studio.revision_id, "version": studio.version, **extra}
    started = studio.client.post(f"{studio.url}/{what}", json=body)
    params = {"revision_id": studio.revision_id, "version": studio.version}
    if what == "optimize":
        params["request"] = started.json().get("request", "0" * 16)
    answer = studio.client.get(f"{studio.url}/{what}", params={k: v for k, v in params.items() if v})
    return started, answer


def send(studio: Studio, keep: int, *steps, **extra) -> None:
    resp = studio.send(keep, *steps, **extra)
    assert resp.status_code == 200, resp.text


def of(answer: dict, rule: str) -> list[dict]:
    return [f for f in answer["findings"] if f["rule"] == rule]


def cut(parts: dict) -> dict:
    return thing("remove_track", parts["track"]["id"])


def test_the_board_is_checked_as_it_is_with_the_unsaved_edits(client, setup, settings):
    studio, parts, _, received, _ = setup
    send(studio, 0, ("Delete the track", [cut(parts)]), ("Move R2", [edit(parts["R2"], x=20)]), cursor=1)
    started, answer = ask(studio, "check")
    assert (started.status_code, answer.headers["cache-control"]) == (202, "private, no-store")
    made = answer.json()
    # KiCad checked the board without the track. This file has no clearances, so its zones were left as they are.
    assert b"(segment" not in received[-1]["board.kicad_pcb"]
    drc = next(c for c in made["checks"] if c["check_id"] == "kicad_drc")
    assert drc["status"] == "ok" and any(f["source"] == "kicad_drc" for f in made["findings"])
    assert (made["status"], made["zones"]["filled"]) == ("done", False) and "clearances" in made["zones"]["message"]
    # Without KiCad, VIA's own check tells that R1 and R2 aren't connected any more. The second step was undone, so R2
    # is where it was.
    settings.eda_url = None
    made = ask(studio, "check")[1].json()
    gone = {f["nets"][0]: f for f in of(made, "net_not_connected")}
    assert set(gone) == {"A", "GND", "VCC"} and gone["A"]["components"] == ["R1", "R2"]
    assert gone["A"]["evidence"] and gone["A"]["region"]["bbox"]["max_x"] < 17
    # Nothing was compared or stored: the revision itself was never analysed.
    assert made["compared_with"] is None and {(f["new"], f["stored_id"]) for f in made["findings"]} == {(None, None)}
    assert client.get(f"/api/v1/designs/{studio.url.split('/')[4]}/analysis-runs").json()["total"] == 0


def test_the_zones_are_filled_before_the_check_when_their_rules_are_known(client, fake_eda):
    register(client, "checks@example.com")
    studio, parts = upload(client, archive(board()), "c.zip")
    received, _ = fake_eda
    send(studio, 0, ("Move R2", [edit(parts["R2"], x=20)]))
    made = ask(studio, "check")[1].json()
    assert made["status"] == "done" and made["zones"]["filled"] is True and made["zones"]["kicad_version"] == "9.0.6"
    # KiCad filled one file and checked another: the one with the new copper in it.
    filled, checked = (KiCadAdapter().parse(r["board.kicad_pcb"], filename="b.kicad_pcb").zones for r in received[-2:])
    assert filled[0].fills != checked[0].fills and checked[0].filled


def test_findings_are_compared_with_the_revisions_own_analysis_and_keep_its_decisions(client, setup, settings):
    studio, parts, _, _, _ = setup
    kicad, settings.eda_url = settings.eda_url, None  # so that VIA's own check looks for missing connections
    design = studio.url.split("/")[4]
    of_revision = lambda: client.get(f"{studio.url}/check", params={"revision_id": studio.revision_id}).json()  # noqa: E731
    assert of_revision()["status"] == "none"
    run = client.post(f"/api/v1/designs/{design}/analysis-runs", json={"options": {"profile": "via-advanced"}}).json()
    before = of_revision()
    assert before["status"] == "done" and all(f["stored_id"] == f["id"] and f["evidence"] for f in before["findings"])
    gnd, known = of(before, "net_not_connected")
    assert (gnd["nets"], known["nets"]) == (["GND"], ["VCC"])
    # Someone decides about one of them.
    decided = client.post(f"/api/v1/findings/{known['id']}/review", json={"status": "reviewed", "reason": "Later."})
    assert decided.status_code == 200, decided.text

    send(studio, 0, ("Delete the track", [cut(parts)]))
    made = ask(studio, "check")[1].json()
    assert made["compared_with"]["run_id"] == run["id"] and made["compared_with"]["revision_number"] == 1
    lines = {f["nets"][0]: (f["new"], f["status"], f["status_reason"]) for f in of(made, "net_not_connected")}
    assert lines == {"A": (True, "open", None), "GND": (False, "open", None), "VCC": (False, "reviewed", "Later.")}
    # Those that aren't new can be reviewed where they are stored.
    stored = {f["fingerprint"]: f["id"] for f in before["findings"]}
    assert all(f["stored_id"] == stored.get(f["fingerprint"]) for f in made["findings"])
    assert all(f["new"] is (f["stored_id"] is None) for f in made["findings"])
    # What a finding is called doesn't change from one check to the next.
    again = ask(studio, "check")[1].json()
    assert [f["id"] for f in again["findings"]] == [f["id"] for f in made["findings"]]

    # A track from C1 to U1 solves one of the others.
    line = {"start": {"x": 5, "y": 24}, "end": {"x": 29, "y": 22}, "width": 0.25, "layer": "F.Cu", "net": "VCC"}
    send(studio, 1, ("Route VCC", [thing("add_track", str(uuid.uuid4()), **line)]))
    made = ask(studio, "check")[1].json()
    assert [f["nets"] for f in of(made, "net_not_connected")] == [["A"], ["GND"]]
    assert [f["nets"] for f in made["resolved"] if f["rule"] == "net_not_connected"] == [["VCC"]]
    # KiCad wasn't there for the revision's analysis, so nobody knows what of its report is new. It looks for missing
    # connections itself, so VIA's check of them didn't run, and doesn't say that they are solved.
    settings.eda_url = kicad
    made = ask(studio, "check")[1].json()
    assert {f["new"] for f in made["findings"] if f["source"] == "kicad_drc"} == {None}
    assert not of(made, "net_not_connected") and all(f["rule"] != "net_not_connected" for f in made["resolved"])


def test_a_check_says_what_went_wrong(client, setup, job_queue, test_redis):
    studio, parts, _, _, behaviour = setup
    send(studio, 0, ("Move R1", [edit(parts["R1"], x=9)]))
    version, studio.version = studio.version, str(uuid.uuid4())
    started, answer = ask(studio, "check")
    assert (started.status_code, started.json()["error"]["code"]) == (409, "draft_conflict")
    assert answer.json()["status"] == "none"
    studio.version = version
    # KiCad isn't needed for the rest of the analysis.
    behaviour["mode"] = "fail"
    made = ask(studio, "check")[1].json()
    drc = next(c for c in made["checks"] if c["check_id"] == "kicad_drc")
    assert (made["status"], drc["status"]) == ("done", "skipped") and "couldn't load" in drc["message"]
    job_queue.alive = set(job_queue.answers)
    started, answer = ask(studio, "check")
    assert (started.status_code, answer.json()["status"]) == (202, "running")
    job_queue.alive, job_queue.fail = set(), True
    assert ask(studio, "check")[0].json()["error"]["code"] == "queue_unavailable"
    job_queue.fail = False
    me = client.get("/api/v1/auth/me").json()["user"]["id"]
    limit = ratelimit.DRAFT_CHECKS_PER_USER
    test_redis.set(f"via:rl:{limit.name}:{me}", limit.max_requests, ex=3600)
    assert ask(studio, "check")[0].status_code == 429
    assert ask(studio, "optimize", objectives=["placement"])[0].status_code == 429


def test_proposals_come_with_the_edits_that_make_them(client, setup):
    studio, parts, _, _, _ = setup
    send(studio, 0, ("Lock U1", [edit(parts["U1"], locked=True)]))
    others = {"constraints": {"fixed_components": ["R1", "R2", "U1"]}}
    started, answer = ask(studio, "optimize", objectives=["placement"], **others)
    assert started.status_code == 202 and len(started.json()["request"]) == 16
    made = answer.json()
    assert made["status"] == "done" and made["candidates"], made["notes"]
    best = made["candidates"][0]
    assert best["metrics_after"]["ratsnest_mm"] < best["metrics_before"]["ratsnest_mm"]
    assert {ch["target"]["label"] for ch in best["changes"]} == {"C1"}
    edits = [e for ch in best["changes"] for e in ch["edits"]]
    assert edits and {ch["blocked"] for ch in best["changes"]} == {None}
    # Nothing has changed until they are taken, as an edit like any other.
    assert (studio.get()["cursor"], len(studio.get()["transactions"])) == (1, 1)
    send(studio, 1, ("Optimize: move C1", edits))
    # Another question about the same board has an answer of its own, and a board that has changed has none yet.
    get = lambda **p: client.get(f"{studio.url}/optimize", params={"revision_id": studio.revision_id, **p})  # noqa: E731
    assert get(version=studio.version, request=started.json()["request"]).json() == {"status": "none"}
    assert get(version=studio.version, request="nope").status_code == 422
    assert ask(studio, "optimize", objectives=[])[0].status_code == 422
    # The optimization as a stored run of the design isn't touched by any of this.
    assert client.get(f"/api/v1/designs/{studio.url.split('/')[4]}/optimization-runs").json() == []


def explain(studio: Studio, question: str = "Is this all right?", **extra):
    body = {"revision_id": studio.revision_id, "version": studio.version, "question": question, **extra}
    return studio.client.post(f"{studio.url}/explain", json=body)


def says(**answer):
    """An answer, whatever the model was sent."""
    return lambda request, schema: schema.model_validate({"answer": "See the facts.", **answer})


def test_the_model_is_told_about_the_board_as_it_is_on_the_screen(client, setup, use_provider, settings):  # noqa: F811
    studio, parts, _, _, _ = setup
    settings.eda_url = None
    send(studio, 0, ("Delete the track", [cut(parts)]), ("Move R2", [edit(parts["R2"], x=20)]))
    suggestion = {"objective": "placement", "components": ["R2"], "why": "It is far from R1 now."}
    provider = use_provider(says(optimizations=[suggestion]), says(), says(), says())
    resp = explain(studio, "Why is R2 here?", focus={"kind": "component", "id": "R2"})
    assert resp.status_code == 200, resp.text
    assert resp.json()["output"]["optimizations"] == [suggestion] and resp.json()["verification"] == "unverified"
    told = ctx_of(provider.requests[0])
    about = told["focus"]["details"]
    assert (about["x_mm"], about["y_mm"], about["pins"]) == (20, 5, ["1: A (2 pads)"])
    assert about["unsaved_edits"] == ["x: 15.0 -> 20.0"] or about["unsaved_edits"] == ["x: 15 -> 20"]
    assert about["nearest_parts_centre_to_centre"][0] == "R1: 15.00 mm"
    assert told["stats"]["track_count"] == 0 and "placement" in told["optimizations"]
    assert [w.split(":")[0] for w in told["warnings"]][-2:] == ["unsaved_edits", "not_checked"]
    assert "@example.com" not in json.dumps(told) and "storage" not in json.dumps(told)

    explain(studio, focus={"kind": "net", "id": "A"})
    assert ctx_of(provider.requests[1])["focus"]["details"]["missing_connections"] == 1

    # A finding of the check they made: VIA knows it, so only its name is sent back.
    found = next(
        f for f in ask(studio, "check")[1].json()["findings"] if f["rule"] == "net_not_connected" and f["nets"] == ["A"]
    )
    focus = {"kind": "finding", "id": found["id"]}
    assert explain(studio, focus=focus).status_code == 404  # which check it is from wasn't said
    checked = studio.version
    assert explain(studio, focus=focus, checked_version=checked).status_code == 200
    told = ctx_of(provider.requests[2])
    assert told["focus"]["details"]["title"] == found["title"] and told["findings"][0]["id"] == found["id"]
    # An edit later the findings are still there, and it says that they are older.
    send(studio, 2, ("Move R1", [edit(parts["R1"], y=8)]))
    assert explain(studio, checked_version=checked).status_code == 200
    assert "old_findings" in json.dumps(ctx_of(provider.requests[3])["warnings"])


def test_the_model_is_told_what_the_analysis_of_the_revision_found(client, setup, use_provider, settings):  # noqa: F811
    studio, parts, _, _, _ = setup
    settings.eda_url = None
    provider = use_provider(says(), says(), says(), says(), says())
    warnings = lambda k: [w.split(":")[0] for w in ctx_of(provider.requests[k])["warnings"]]  # noqa: E731
    explain(studio)
    assert "not_checked" in warnings(0)  # which isn't the same as that nothing was found
    client.post(f"/api/v1/designs/{studio.url.split('/')[4]}/analysis-runs", json={})
    own = client.get(f"{studio.url}/check", params={"revision_id": studio.revision_id}).json()
    assert own["run_id"] and own["findings"]
    explain(studio)
    assert "not_checked" not in warnings(1) and ctx_of(provider.requests[1])["findings"]
    # With edits by now, that is still what they see.
    send(studio, 0, ("Move R1", [edit(parts["R1"], y=8)]))
    focus = {"kind": "finding", "id": own["findings"][0]["id"]}
    assert explain(studio, focus=focus, checked_version="revision").status_code == 200
    assert warnings(2)[-2:] == ["unsaved_edits", "old_findings"]
    explain(studio)
    assert "not_checked" in warnings(3)
    send(studio, 1, cursor=0)  # undone: it is about the board as it is
    assert explain(studio, focus=focus, checked_version="revision").status_code == 200
    assert not {"unsaved_edits", "old_findings"} & set(warnings(4))
    assert explain(studio, checked_version="none").status_code == 422


def test_a_proposal_is_explained_from_what_the_optimizer_computed(client, setup, use_provider):  # noqa: F811
    studio, _, _, _, _ = setup
    started, answer = ask(studio, "optimize", objectives=["placement"])
    best = answer.json()["candidates"][0]
    gain = best["metrics_after"]["ratsnest_mm"]
    provider = use_provider(says(numbers_used=[{"value": gain, "unit": "mm", "source": "ratsnest_mm"}]), says())
    focus = {"kind": "proposal", "id": best["key"]}
    resp = explain(studio, "What does this cost me?", focus=focus, proposals=started.json()["request"])
    assert resp.status_code == 200, resp.text
    about = ctx_of(provider.requests[0])["focus"]["details"]
    assert about["title"] == best["title"] and about["number_of_changes"] == len(best["changes"])
    assert any(line.startswith("ratsnest_mm: ") for line in about["metrics_before_and_after"])
    assert explain(studio, focus=focus, proposals="0" * 16).status_code == 404


def test_only_what_via_offers_can_be_suggested(client, setup, use_provider):  # noqa: F811
    studio, _, _, _, _ = setup
    use_provider(says(optimizations=[{"objective": "reroute everything", "components": [], "why": "It would help."}]))
    resp = explain(studio)
    assert (resp.status_code, resp.json()["error"]["code"]) == (502, "ai_output_rejected")


def test_external_models_need_consent_and_ai_can_be_off(client, setup, use_provider, app):  # noqa: F811
    studio, _, _, _, _ = setup
    assert (explain(studio).status_code, explain(studio).json()["error"]["code"]) == (503, "ai_disabled")
    provider = use_provider(says(), external=True)
    assert explain(studio).json()["error"]["code"] == "consent_required"
    assert provider.requests == []


def test_nobody_else_gets_the_answers_about_a_draft(make_client, client, setup):
    studio, parts, project, _, _ = setup
    send(studio, 0, ("Delete the track", [cut(parts)]))
    assert ask(studio, "check")[1].json()["status"] == "done"
    request = ask(studio, "optimize", objectives=["placement"])[0].json()["request"]
    viewer = make_client()
    register(viewer, "viewer@example.com")
    added = client.post(f"/api/v1/projects/{project}/members", json={"email": "viewer@example.com", "role": "viewer"})
    assert added.status_code == 201
    theirs = Studio(viewer, studio.url.split("/")[4], studio.revision_id)
    theirs.version = studio.version
    for what, extra in (("check", {}), ("optimize", {"objectives": ["placement"]})):
        assert (
            viewer.post(
                f"{theirs.url}/{what}", json={"revision_id": theirs.revision_id, "version": None, **extra}
            ).status_code
            == 403
        )
        params = {"revision_id": theirs.revision_id, "version": theirs.version, "request": request}
        assert viewer.get(f"{theirs.url}/{what}", params=params).json()["status"] == "none"
    # What the project's own analysis found is for everyone in it.
    client.post(f"/api/v1/designs/{studio.url.split('/')[4]}/analysis-runs", json={})
    assert viewer.get(f"{theirs.url}/check", params={"revision_id": theirs.revision_id}).json()["status"] == "done"
