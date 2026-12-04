"""R7-3: the demo press sends the product codes the app gives it (master codes on a new demo), same recipes by position."""
from sim.plant import LEGACY_PRODUCTS, TabletPress, sim_products


def test_sim_products_from_env_or_legacy(monkeypatch):
    monkeypatch.delenv("HISTORIAN_SIM_PRODUCTS", raising=False)
    assert sim_products() == LEGACY_PRODUCTS
    assert sim_products("") == LEGACY_PRODUCTS
    assert sim_products("FG-PCM500, FG-MET500") == ("FG-PCM500", "FG-MET500")
    monkeypatch.setenv("HISTORIAN_SIM_PRODUCTS", "FG-PCM500,FG-MET500")
    assert TabletPress("P", 1).products == ("FG-PCM500", "FG-MET500")


def test_recipe_by_position():
    old = TabletPress("P", 1, products=LEGACY_PRODUCTS)
    new = TabletPress("P", 1, products=("FG-PCM500", "FG-MET500"))
    for p, code in ((old, "MET850"), (new, "FG-MET500")):
        p.product = code
    assert old._target() == new._target() == (920.0, 42.0, 15.8)
    old.product, new.product = "PARA500", "FG-PCM500"
    assert old._target() == new._target() == (560.0, 55.0, 11.2)
