# ruff: noqa: E501  (test data)
"""Versions of a design: their names, going back to one and forward again, and what KiCad says about each file.

KiCad is a stand-in that counts what VIA reads (``fake_eda``); ``scripts/kicad_compare.py --open`` asks the real one.
"""

from __future__ import annotations

import pytest
from sqlalchemy import select

from tests.engineering.synthetic import Board
from tests.integration.conftest import register
from via_api.models import ActivityLog, DesignRevision


def board(x: float = 5) -> bytes:
    b = Board().footprint("R1", x, 5, [{"net": "A"}]).footprint("R2", 15, 5, [{"net": "A"}])
    return b.track((x, 5), (15, 5), 0.2, "A").bytes()


class History:
    """A design in its project, with the changes and uploads that a test makes."""

    def __init__(self, client, data: bytes | None = None):
        self.client = client
        self.project = client.post("/api/v1/projects", json={"name": "Versions"}).json()
        self.design_id = self.upload(data or board())["design"]["id"]

    def upload(self, data: bytes, **form) -> dict:
        resp = self.client.post("/api/v1/pcb/import", data={"project_id": self.project["id"], **form},
                                files={"file": ("board.kicad_pcb", data, "application/octet-stream")})  # fmt: skip
        assert resp.status_code in (201, 202), resp.text
        return resp.json()

    def change(self, x: float, title: str = "Move R1") -> dict:
        """The set that moves R1 there, applied to the current revision."""
        norm = self.client.get(f"/api/v1/pcb/{self.design_id}/normalized").json()
        r1 = next(c for c in norm["components"] if c["reference"] == "R1")
        move = {"kind": "move_component", "target": {"kind": "component", "id": r1["id"]}, "after": {"x": x, "y": 5}}
        made = self.client.post(
            f"/api/v1/designs/{self.design_id}/change-sets", json={"title": title, "changes": [move]}
        )
        assert made.status_code == 201, made.text
        self.client.post(f"/api/v1/change-sets/{made.json()['id']}/apply")
        return self.set(made.json()["id"])

    def set(self, cs_id: str) -> dict:
        return self.client.get(f"/api/v1/change-sets/{cs_id}").json()

    def restore(self, number: int):
        return self.client.post(f"/api/v1/revisions/{self.revisions()[number]['id']}/restore")

    def design(self) -> dict:
        return self.client.get(f"/api/v1/designs/{self.design_id}").json()

    def revisions(self) -> dict[int, dict]:
        return {r["revision_number"]: r for r in self.design()["revisions"]}

    def current(self) -> int:
        return self.design()["current_revision"]["revision_number"]


@pytest.fixture
def history(client) -> History:
    register(client, "versions@example.com")
    return History(client)


# ------------------------------------------------------------------------- names


def test_a_version_has_a_name_until_it_is_taken_away(history, db):
    rev = history.revisions()[1]
    assert (rev["name"], rev["parent_revision_id"]) == (None, None)
    url = f"/api/v1/revisions/{rev['id']}"
    named = history.client.patch(url, json={"name": "  Sent to the factory "})
    assert (named.status_code, named.json()["name"]) == (200, "Sent to the factory")
    assert history.revisions()[1]["name"] == "Sent to the factory"
    # Saying the same again is no news.
    history.client.patch(url, json={"name": "Sent to the factory"})
    assert history.client.patch(url, json={"name": None}).json()["name"] is None
    log = db.scalars(select(ActivityLog).where(ActivityLog.action == "revision.named").order_by(ActivityLog.created_at))
    assert sorted((e.details["revision"], e.details["name"] or "") for e in log) == [
        (1, ""),
        (1, "Sent to the factory"),
    ]
    for bad in ({"name": ""}, {"name": "x" * 121}, {"name": "a\x00b"}, {}):
        assert history.client.patch(url, json=bad).status_code == 422, bad


# ------------------------------------------------------------------------- going back and forward


def test_going_back_and_forward_again(history, db):
    first, second = history.change(7, "First"), history.change(9, "Second")
    assert (history.current(), [history.revisions()[n]["parent_revision_id"] is None for n in (1, 2, 3)]) == (
        3,
        [True, False, False],
    )

    def states() -> list[str]:
        return [history.set(cs["id"])["status"] for cs in (first, second)]

    # Right back to the upload: neither set is in the board any more.
    back = history.restore(1)
    assert (back.status_code, back.json()["revision_number"], history.current(), states()) == (
        200,
        1,
        1,
        ["rolled_back"] * 2,
    )
    assert history.set(first["id"])["rolled_back_at"]
    # Into the middle, and to the end again.
    assert (history.restore(2).status_code, history.current(), states()) == (200, 2, ["applied", "rolled_back"])
    assert history.set(first["id"])["rolled_back_at"] is None
    assert (history.restore(3).status_code, history.current(), states()) == (200, 3, ["applied"] * 2)
    again = history.restore(3)
    assert (again.status_code, again.json()["error"]["code"]) == (409, "already_current")
    log = [e.details for e in db.scalars(select(ActivityLog).where(ActivityLog.action == "revision.restored"))]
    assert sorted((e["from"], e["revision"]) for e in log) == [(1, 2), (2, 3), (3, 1)]
    # Work goes on from the revision that was gone back to: that makes a branch, and its sets count, not the others.
    history.restore(1)
    third = history.change(11, "Third")
    revs = history.revisions()
    assert (history.current(), revs[4]["parent_revision_id"]) == (4, revs[1]["id"])
    assert [*states(), history.set(third["id"])["status"]] == ["rolled_back", "rolled_back", "applied"]
    history.restore(2)
    assert [*states(), history.set(third["id"])["status"]] == ["applied", "rolled_back", "rolled_back"]


def test_a_new_upload_does_not_take_back_what_was_changed_before_it(history):
    """It was most likely made from the last revision, and in any case nobody took the changes back."""
    cs = history.change(7)
    history.upload(board(9), design_id=history.design_id)
    assert (history.current(), history.set(cs["id"])["status"]) == (3, "applied")
    for number, status in ((2, "applied"), (3, "applied"), (1, "rolled_back"), (3, "rolled_back"), (2, "applied")):
        assert history.restore(number).status_code == 200
        assert (history.current(), history.set(cs["id"])["status"]) == (number, status)


def test_not_while_changes_are_being_applied(history, job_queue):
    history.change(7)
    job_queue.run = False
    cs = history.change(9)
    assert cs["status"] == "applying"
    refused = history.restore(1)
    assert (refused.status_code, refused.json()["error"]["code"], history.current()) == (409, "apply_in_progress", 2)


def test_not_to_a_revision_that_was_never_read(history, db):
    history.change(7)
    db.scalar(select(DesignRevision).where(DesignRevision.revision_number == 1)).status = "failed"
    db.flush()
    refused = history.restore(1)
    assert (refused.status_code, refused.json()["error"]["code"]) == (409, "not_parsed")


def test_viewers_look_but_do_not_touch(history, make_client):
    cs = history.change(7)
    viewer = make_client()
    register(viewer, "versions-viewer@example.com")
    history.client.post(
        f"/api/v1/projects/{history.project['id']}/members",
        json={"email": "versions-viewer@example.com", "role": "viewer"},
    )
    first = history.revisions()[1]["id"]
    for method, path, body in (
        ("PATCH", f"/revisions/{first}", {"name": "Mine"}),
        ("POST", f"/revisions/{first}/restore", None),
    ):
        assert viewer.request(method, f"/api/v1{path}", json=body).status_code == 403
    rows = viewer.get(f"/api/v1/designs/{history.design_id}/lineage").json()
    assert [(r["revision_number"], r["title"], r["change_set_id"]) for r in rows] == [
        (1, None, None),
        (2, "Move R1", cs["id"]),
    ]
    # An archived project is only to be looked at, for everyone.
    history.client.post(f"/api/v1/projects/{history.project['id']}/archive")
    assert history.client.patch(f"/api/v1/revisions/{first}", json={"name": "Late"}).status_code == 409
    assert history.restore(1).status_code == 409


def test_the_history_says_what_the_last_analysis_found(history):
    history.client.post(f"/api/v1/designs/{history.design_id}/analysis-runs", json={})
    run = history.client.post(f"/api/v1/designs/{history.design_id}/analysis-runs", json={}).json()
    count = history.client.get(f"/api/v1/analysis-runs/{run['id']}").json()["summary"]["finding_count"]
    history.change(7)  # is analysed too, as its base was
    rows = history.client.get(f"/api/v1/designs/{history.design_id}/lineage").json()
    assert (rows[0]["finding_count"], type(rows[1]["finding_count"])) == (count, int)


# ------------------------------------------------------------------------- what KiCad says


def test_kicad_opens_what_is_uploaded_and_what_is_saved(client, fake_eda):
    _, behaviour = fake_eda
    seen = []
    behaviour["open"] = lambda files, counts: seen.append(files["board.kicad_pcb"]) or {"opens": True, "counts": counts}
    register(client, "versions@example.com")
    data = board()
    history = History(client, data)
    agrees = {"version": "9.0.6", "opens": True, "differences": []}
    assert (history.revisions()[1]["kicad"], seen) == (agrees, [data])
    cs = history.change(7)
    assert (cs["result"]["kicad"], history.revisions()[2]["kicad"], len(seen)) == (agrees, agrees, 2)
    # KiCad was asked about the file that was stored.
    assert client.get(f"/api/v1/change-sets/{cs['id']}/download").content == seen[1]


def test_what_kicad_counts_otherwise_is_told(client, fake_eda):
    _, behaviour = fake_eda
    behaviour["open"] = lambda files, counts: {"opens": True, "counts": {**counts, "tracks": 0, "pads": "?"}}
    register(client, "versions@example.com")
    history = History(client)
    odd = {"version": "9.0.6", "opens": True, "differences": [{"what": "tracks", "kicad": 0, "via": 1}]}
    assert (history.revisions()[1]["kicad"], history.change(7)["result"]["kicad"]) == (odd, odd)


@pytest.mark.parametrize("answer", ["refuses", "crashes"])
def test_a_file_that_kicad_cannot_open_is_not_saved(client, fake_eda, monkeypatch, answer):
    from via_api import eda

    if answer == "crashes":
        real = eda.EdaClient.open

        def crash(self, bundle):
            got = real(self, bundle)
            return (
                got
                if got["board"]["opens"]
                else {"ok": False, "error": {"code": "open_failed", "message": "x"}, "kicad_version": "9.0.6"}
            )

        monkeypatch.setattr(eda.EdaClient, "open", crash)
    _, behaviour = fake_eda
    data = board()
    behaviour["open"] = lambda files, counts: {"opens": files["board.kicad_pcb"] == data, "counts": counts}
    register(client, "versions@example.com")
    history = History(client, data)
    cs = history.change(7)
    assert (cs["status"], cs["error_code"], history.current(), list(history.revisions())) == (
        "failed",
        "kicad_cannot_open",
        1,
        [1],
    )
    assert (
        cs["error_message"]
        == "KiCad 9.0.6 can't open the board with these changes, although it opens the one without them. VIA didn't save it."
    )


def test_a_board_that_kicad_never_opened_can_still_be_edited(client, fake_eda):
    """VIA read it, and its changes aren't what is wrong with it."""
    _, behaviour = fake_eda
    behaviour["open"] = lambda files, counts: {"opens": False}
    register(client, "versions@example.com")
    history = History(client)
    refused = {"version": "9.0.6", "opens": False, "differences": []}
    assert (history.revisions()[1]["kicad"], history.change(7)["result"]["kicad"], history.current()) == (
        refused,
        refused,
        2,
    )


@pytest.mark.parametrize("mode", ["fail", "busy", "older", "missing", "down"])
def test_without_kicad_nothing_is_claimed(client, fake_eda, settings, monkeypatch, mode):
    from via_api import eda

    _, behaviour = fake_eda
    behaviour["mode"] = mode
    monkeypatch.setattr(eda, "BUSY_WAIT_SECONDS", 0)
    if mode in {"missing", "down"}:
        settings.eda_url = None if mode == "missing" else "http://127.0.0.1:9"
    register(client, "versions@example.com")
    history = History(client)
    cs = history.change(7)
    assert (cs["status"], "kicad" in cs["result"], [r["kicad"] for r in history.revisions().values()]) == (
        "applied",
        False,
        [None, None],
    )
