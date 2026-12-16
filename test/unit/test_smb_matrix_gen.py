"""Unit tests for cli/smb-matrix-gen. Run: pytest test/unit

They need `testparm` (Samba) on PATH, as the generator does; they read
/etc/samba/smb.conf for the testparm probe but write nothing outside tmp_path.
"""
import importlib.machinery
import importlib.util
import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
GEN = ROOT / "cli" / "smb-matrix-gen"
EXAMPLE = ROOT / "cli" / "smb-matrix.example.toml"
LIVE = Path("/etc/samba/smb-matrix.toml")

pytestmark = pytest.mark.skipif(shutil.which("testparm") is None, reason="needs testparm")


def load():
    loader = importlib.machinery.SourceFileLoader("smb_matrix_gen", str(GEN))
    spec = importlib.util.spec_from_loader("smb_matrix_gen", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


gen = load()


def share(**extra):
    s = {"path": "/tmp", "force_user": "fs", "hosts": ["10.0.0.0/24"], "rw": ["alice"], "ro": []}
    if extra:
        s["extra"] = extra
    return {"shares": {"t": s}}


def render(matrix):
    return gen.render(matrix, Path("/tmp/m.toml"))


# --- Samba's parameter list (D15) ---------------------------------------------

def test_parameter_list_has_both_sections_and_synonyms():
    p = gen.samba_parameters()
    assert p["local"]["directory"] == "path"
    assert p["local"]["writeable"] == "read only"  # an inverse synonym
    assert p["local"]["allowhosts"] == "hosts allow"
    assert p["global"]["deadtime"] == "deadtime"


def test_reserved_names_are_samba_names():
    """A misspelt reserved name would protect nothing."""
    for name in gen.RESERVED_SHARE | gen.RESERVED_GLOBAL:
        assert gen.lookup(name) is not None, name


def test_renamed_reserved_global_still_refused():
    """4.25 made `smb ports` a synonym of `server smb transports`: both refused."""
    for key in ("smb_ports", "server smb transports"):
        with pytest.raises(gen.MatrixError, match="posture"):
            render({"globals": {key: "139"}, **share()})


def test_unreadable_parameter_list_is_a_tool_error():
    with pytest.raises(gen.ToolError):
        gen.parse_parameters("")
    with pytest.raises(gen.ToolError):
        gen.parse_parameters("[local]\npath=P_STRING,\n")


# --- the reserved-key bypass, closed --------------------------------------------

@pytest.mark.parametrize("key", [
    "directory",       # synonym of path
    "allow_hosts",     # synonym of hosts allow
    "Valid_Users",     # case
    "writeable",       # inverse synonym of read only
    "write ok",        # inverse synonym, with a space
    "forceuser",       # whitespace squeezed out
    "include",         # a share-level parameter: an included file could redefine the share
])
def test_extra_cannot_reach_a_reserved_key_by_another_spelling(key):
    with pytest.raises(gen.MatrixError, match="the matrix owns it"):
        render(share(**{key: "x"}))


@pytest.mark.parametrize("key", ["Include", "bind_interfaces_only", "bindinterfacesonly"])
def test_globals_cannot_reach_a_reserved_key_by_another_spelling(key):
    with pytest.raises(gen.MatrixError, match="posture"):
        render({"globals": {key: "x"}, **share()})


# --- unknown names -----------------------------------------------------------------

def test_unknown_share_key_is_refused_with_a_suggestion():
    with pytest.raises(gen.MatrixError, match=r"'vfs objcts'.*did you mean 'vfs objects'"):
        render(share(vfs_objcts="snapper"))


def test_unknown_global_key_is_refused():
    with pytest.raises(gen.MatrixError, match="not a Samba global parameter"):
        render({"globals": {"deadtme": 15}, **share()})


def test_share_parameter_in_globals_is_refused():
    """D15 as decided: a [globals] key must be in testparm's [global] list."""
    with pytest.raises(gen.MatrixError, match="share parameter, not a global one"):
        render({"globals": {"vfs_objects": "snapper"}, **share()})


def test_global_parameter_in_extra_is_refused():
    with pytest.raises(gen.MatrixError, match="global parameter, not a share one"):
        render(share(deadtime=15))


def test_parametric_names_pass_through():
    text = render(share(**{"fruit:metadata": "stream"}))
    assert "fruit:metadata = stream" in text


def test_known_keys_render_as_written():
    text = render({"globals": {"deadtime": 15}, **share(vfs_objects="snapper", browsable=False)})
    assert "deadtime = 15" in text
    assert "vfs objects = snapper" in text
    assert "browsable = no" in text


def test_two_spellings_of_one_parameter_are_refused():
    with pytest.raises(gen.MatrixError, match="twice"):
        render(share(browseable=True, browsable=False))


# --- the shipped and the live matrix still render ------------------------------

def test_example_matrix_renders(tmp_path):
    """The example's /srv paths need not exist here; point them somewhere real."""
    import tomllib
    m = tomllib.loads(EXAMPLE.read_text())
    for s in m["shares"].values():
        s["path"] = str(tmp_path)
    render(m)


# --- share paths (D17) ------------------------------------------------------------

def with_path(path):
    m = share()
    m["shares"]["t"]["path"] = str(path)
    return m


def test_missing_path_is_refused(tmp_path):
    with pytest.raises(gen.MatrixError, match=r"share \[t\] path .* does not exist"):
        render(with_path(tmp_path / "nowhere"))


def test_path_below_a_file_is_refused(tmp_path):
    f = tmp_path / "f"
    f.write_text("")
    with pytest.raises(gen.MatrixError, match="does not exist"):
        render(with_path(f / "sub"))


def test_file_path_is_refused(tmp_path):
    f = tmp_path / "f"
    f.write_text("")
    with pytest.raises(gen.MatrixError, match="is not a directory"):
        render(with_path(f))


def test_existing_directory_and_symlink_to_one_render(tmp_path):
    render(with_path(tmp_path))
    link = tmp_path / "link"
    link.symlink_to(tmp_path)
    render(with_path(link))


def test_substituted_path_is_not_judged():
    render(with_path("/home/%U/nowhere"))


def test_unstattable_path_is_not_judged(tmp_path):
    locked = tmp_path / "locked"
    locked.mkdir()
    (locked / "inner").mkdir()
    locked.chmod(0)
    try:
        render(with_path(locked / "inner"))
    finally:
        locked.chmod(0o755)


@pytest.mark.skipif(not LIVE.is_file(), reason="no live matrix on this host")
def test_live_matrix_renders():
    import tomllib
    render(tomllib.loads(LIVE.read_text()))


# --- the JSON seam carries the refusal as a finding ------------------------------

def test_json_reports_a_refused_key_as_a_finding(tmp_path):
    m = tmp_path / "m.toml"
    m.write_text('[shares.t]\npath = "/tmp"\nforce_user = "fs"\nhosts = ["10.0.0.0/24"]\n'
                 'rw = ["alice"]\nro = []\n[shares.t.extra]\ndirectory = "/etc"\n')
    r = subprocess.run([sys.executable, str(GEN), "--json", "--matrix", str(m)],
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    v = json.loads(r.stdout)["validation"]
    assert v["render_ok"] is False
    assert "'directory' (Samba reads it as 'path')" in v["message"]
