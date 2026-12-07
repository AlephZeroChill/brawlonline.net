"""Two builds of Project+ in one online match: a player on P+'s own card against a player on
another build of the same release (a tournament build, a player's own), through the game's online
menus and the real server.

The other build is a template user folder of its own (the P+ template with that build's SD card),
named by PPHARNESS_CUSTOM_TEMPLATE; without it the tests are skipped. The barrier compares the two
setups by what decides a match (docs/game-code.md, "Two builds of P+ at the barrier"): a costume
is each card's own file, and the Code Menu is compared line by line.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path
from typing import Any, Callable

import pytest

from ppharness.backend import OnlineBackend
from ppharness.instance import DolphinInstance

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "harness" / "tools"))
import online_set  # noqa: E402
from ppharness import brawl as B  # noqa: E402
from test_online_game import _connected_direct, backend  # noqa: E402,F401 (the fixture)

pytestmark = [pytest.mark.dolphin, pytest.mark.server, pytest.mark.gpu]

CUSTOM = os.environ.get("PPHARNESS_CUSTOM_TEMPLATE")


def _costumes_of(g: Any, char_kind: int) -> int:
    """How many costumes this game's card gives a character (the list the game plugin reads:
    the character select's slot table, +8 a list of colour / file pairs ending in colour 0x0C)."""
    for slot in range(0x38):
        entry = g.c.read_mem(0x80585B00 + slot * 0x10, 0x10)
        lst = int.from_bytes(entry[8:12], "big")
        if entry[0] != char_kind or not 0x80000000 <= lst < 0x81800000:
            continue
        pairs = g.c.read_mem(lst, 0x40)
        return next((n for n in range(0x20) if pairs[2 * n] == 0x0C), 0x20)
    return 0


@pytest.mark.slow
def test_direct_game_between_two_builds_with_a_costume_only_one_has(
        backend: OnlineBackend, dolphin: Callable[..., DolphinInstance], gpu_backend: str) -> None:
    """A on P+'s card, B on the other build's, where B's character has more costumes: B plays its
    last one, a number A's card has no file for. Both build the match (A shows B in a costume of
    its own), the barrier lets it start, and every confirmed frame's checksum agrees to game set."""
    if not CUSTOM:
        pytest.skip("PPHARNESS_CUSTOM_TEMPLATE names no other build")

    def factory(name: str | None = None, **kw: Any) -> DolphinInstance:
        if name == "game-b":
            kw["template"] = CUSTOM
        return dolphin(name, **kw)

    picked: dict[str, int] = {}

    def last_costume(g: Any) -> None:
        # Y takes the costume before the first one: the character's last on this card.
        first = g.css()["costume"]
        g.press_until("Y", lambda: g.css()["costume"] != first, "Y to the last costume", tries=6)
        picked["costume"] = g.css()["costume"]

    a, b, _ua, _ub = _connected_direct(backend, factory, gpu_backend, "custom-builds", ("stock", "cust"),
                                       on_css=(None, last_costume))
    online_set.OWN_SKINS = True
    try:
        rep = online_set.play_set([a, b], games=1, mode="direct")
    finally:
        online_set.OWN_SKINS = False
    game = rep["games"][0]
    assert game["checksums"]["mismatches"] == 0 and game["checksums"]["compared"] > 300, game
    # B is the second port of the match (A hosts): its character, from the match A built.
    import re
    kind = int(re.findall(r"character=(\d+)", game["setup"])[1])
    here, there = _costumes_of(a, kind), _costumes_of(b, kind)
    print(f"character {kind:#x}: costume {picked['costume']} of {there} on the other build, {here} on P+")
    assert picked["costume"] == there - 1, (picked, there)
    if picked["costume"] >= here:
        log = (a.inst.user_dir / "Logs" / "dolphin.log").read_text(errors="replace")
        assert "the two setups agree" in log, "A's barrier never met a setup of another card"
    for g in (a, b):
        g.c.mm_cancel()
