"""Shares sold at Schwab drop off; other brokers' shares and failed reads don't."""
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import positions  # noqa: E402

HELD = {"shares": 100, "costBasis": 80.0}


class Rig:
    def __init__(self, monkeypatch):
        self.now, self.read = 1_800_000_000.0, ({}, None)
        self.cfg = {"watchlist": []}
        monkeypatch.setattr(positions, "schwab_shares", lambda: self.read)
        monkeypatch.setattr(positions.time, "time", lambda: self.now)

    def type(self, sym, shares, basis):
        self.cfg["watchlist"] = [w for w in self.cfg["watchlist"] if w["symbol"] != sym]
        self.cfg["watchlist"].append({"symbol": sym, "shares": shares, "costBasis": basis})

    def see(self, *syms, err=None):
        self.read = ({s: dict(HELD) for s in syms}, err)
        return {w["symbol"]: (w["shares"], w["costBasis"], w["sharesSource"])
                for w in positions.effective_watchlist(self.cfg)}


@pytest.fixture
def rig(monkeypatch, tmp_path):
    positions.init_storage(tmp_path)
    return Rig(monkeypatch)


GONE = (None, None, None)


def test_sale_drops_off_and_fidelity_stays(rig):
    rig.type("RKLB", 100, 83.56)
    rig.type("NVDA", 100, 68.15)
    assert rig.see("RKLB", "ASTS")["RKLB"] == (100, 83.56, "schwab")
    out = rig.see("ASTS")
    assert out["RKLB"] == GONE
    assert out["NVDA"] == (100, 68.15, "manual")
    assert positions.share_view(rig.cfg)["sold"] == ["DIS", "F", "RKLB"]


def test_already_sold_names_are_hidden_from_the_first_read(rig):
    rig.type("DIS", 100, 121.2)
    assert rig.see("ASTS")["DIS"] == GONE
    assert rig.see(err="token expired")["DIS"] == GONE


@pytest.mark.parametrize("err", ["token expired", None])
def test_failed_or_empty_read_is_not_a_sale(rig, err):
    rig.type("RKLB", 100, 83.56)
    rig.see("RKLB", "ASTS")
    assert rig.see(err=err)["RKLB"] == (100, 83.56, "manual")
    assert rig.see("RKLB", "ASTS")["RKLB"] == (100, 83.56, "schwab")


def test_typed_shares_from_before_a_schwab_lot_come_back(rig):
    rig.type("NVDA", 100, 68.15)
    rig.see("ASTS")
    rig.see("NVDA", "ASTS")          # put assigned at Schwab
    assert rig.see("ASTS")["NVDA"] == (100, 68.15, "manual")


def test_typing_shares_after_a_sale_counts_again(rig):
    rig.type("RKLB", 100, 83.56)
    rig.see("RKLB", "ASTS")
    rig.see("ASTS")
    positions.forget_sale("rklb")
    rig.type("RKLB", 50, 60.0)
    assert rig.see("ASTS")["RKLB"] == (50, 60.0, "manual")


def test_new_lot_uses_schwab_basis_but_a_blip_keeps_the_typed_one(rig):
    rig.type("RKLB", 100, 83.56)
    rig.see("RKLB", "ASTS")
    rig.see("ASTS")
    rig.now += 60
    assert rig.see("RKLB", "ASTS")["RKLB"] == (100, 83.56, "schwab")
    rig.see("ASTS")
    rig.now += 14 * 86400
    assert rig.see("RKLB", "ASTS")["RKLB"] == (100, 80.0, "schwab")
    assert positions.share_view(rig.cfg)["oldBasis"] == {"RKLB": 83.56}
    rig.type("RKLB", 100, 78.5)      # a basis typed for the new lot wins
    assert rig.see("RKLB", "ASTS")["RKLB"] == (100, 78.5, "schwab")
