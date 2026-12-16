"""Unit tests for cli/smb-matrix-gen. Run: pytest test/unit

They need `testparm` (Samba) on PATH, as the generator does; they read
/etc/samba/smb.conf for the testparm probe but write nothing outside tmp_path.
"""
import importlib.machinery
import importlib.util
import json
import os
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


# --- --edit: the write seam (D14, D16) ------------------------------------------

MATRIX = '''# policy for the test host -- this comment must survive every edit

[shares.t]
path = "{path}"
force_user = "fs"
hosts = ["10.0.0.0/24"]  # LAN only
rw = ["alice", "bob"]
ro = []

[shares.u]
# a second share, untouched by the edits below
path = "{path}"
force_user = "fs"
hosts = ["10.0.0.0/24"]
rw = ["alice"]
ro = ["bob"]
'''


@pytest.fixture
def host(tmp_path, monkeypatch):
    """A matrix, smb.conf and installed shares.conf, all under tmp_path."""
    share_dir = tmp_path / "share"
    share_dir.mkdir()
    matrix = tmp_path / "smb-matrix.toml"
    matrix.write_text(MATRIX.format(path=share_dir))
    target = tmp_path / "shares.conf"
    smbconf = tmp_path / "smb.conf"
    smbconf.write_text(f"[global]\n   server role = standalone\n   include = {target}\n")
    monkeypatch.setattr(gen, "TARGET", target)
    monkeypatch.setattr(gen, "SMBCONF", smbconf)
    monkeypatch.setenv("XDG_RUNTIME_DIR", str(tmp_path))
    # these files are the test runner's; on the machine the owner is root
    monkeypatch.setattr(gen, "APPLY_OWNER", os.getuid())
    import tomllib
    target.write_text(gen.render(tomllib.loads(matrix.read_text()), matrix))
    target.chmod(0o640)
    return matrix


def edit(capsys, matrix, *ops):
    gen.emit_edit(matrix, json.dumps(list(ops)))
    return json.loads(capsys.readouterr().out)


def access(share, user, level):
    return {"op": "set-access", "share": share, "user": user, "access": level}


def test_edit_moves_one_user_and_keeps_every_comment(host, capsys):
    before = host.read_text()
    out = edit(capsys, host, access("t", "bob", "ro"))
    assert out["changed"] is True
    assert out["matrix"]["base_sha256"] == gen.sha256(before.encode())
    assert host.read_text() == before, "--edit must never write the matrix"
    cand = Path(out["candidate"]["matrix"]["path"]).read_text()
    changed = [ln for ln in out["candidate"]["matrix"]["diff"].splitlines()
               if ln[:1] in "+-" and not ln.startswith(("+++", "---"))]
    assert changed == ['-rw = ["alice", "bob"]', '-ro = []', '+rw = ["alice"]', '+ro = ["bob"]']
    assert "this comment must survive" in cand and "# LAN only" in cand
    assert out["validation"] == {"render_ok": True, "testparm_ok": True, "message": ""}


def test_edit_offers_two_staged_renames_then_the_reload(host, capsys):
    out = edit(capsys, host, access("t", "bob", "ro"))
    st = gen.TARGET.stat()
    cand = out["candidate"]
    me = str(os.getuid())
    staged_m = str(host.with_name(".smb-matrix.toml.new"))
    staged_c = str(gen.TARGET.with_name(".shares.conf.new"))
    assert out["apply"] == [
        ["install", "-o", me, "-g", str(host.stat().st_gid), "-m", "0644", cand["matrix"]["path"], staged_m],
        ["mv", "-f", "-T", staged_m, str(host)],
        ["install", "-o", me, "-g", str(st.st_gid), "-m", "0640", cand["shares_conf"]["path"], staged_c],
        ["mv", "-f", "-T", staged_c, str(gen.TARGET)],
        ["smbcontrol", "all", "reload-config"],
    ]
    assert out["apply_blocked"] is None


def test_edit_offers_a_restore_of_what_was_there(host, capsys):
    before_m, before_c = host.read_text(), gen.TARGET.read_text()
    out = edit(capsys, host, access("t", "bob", "ro"))
    r = out["restore"]
    assert Path(r["matrix"]["path"]).read_text() == before_m
    assert Path(r["shares_conf"]["path"]).read_text() == before_c
    assert r["matrix"]["sha256"] == gen.sha256(before_m.encode())
    assert r["shares_conf"]["sha256"] == gen.sha256(before_c.encode())
    assert [c[0] for c in r["commands"]] == ["install", "mv", "install", "mv", "smbcontrol"]
    assert r["commands"][0][7] == r["matrix"]["path"] and r["commands"][1][4] == str(host)
    assert r["commands"][2][7] == r["shares_conf"]["path"] and r["commands"][3][4] == str(gen.TARGET)


def test_running_apply_then_restore_returns_the_files_byte_for_byte(host, capsys):
    """The commands themselves, minus install's chown (not root here) and the reload."""
    before_m, before_c = host.read_bytes(), gen.TARGET.read_bytes()
    out = edit(capsys, host, access("t", "bob", "ro"))

    def run(cmds):
        for c in cmds:
            if c[0] == "install":
                shutil.copyfile(c[7], c[8])
                os.chmod(c[8], int(c[6], 8))
            elif c[0] == "mv":
                os.rename(c[3], c[4])
    run(out["apply"])
    assert host.read_text() == Path(out["candidate"]["matrix"]["path"]).read_text()
    assert not host.with_name(".smb-matrix.toml.new").exists()
    run(out["restore"]["commands"])
    assert host.read_bytes() == before_m and gen.TARGET.read_bytes() == before_c
    assert oct(gen.TARGET.stat().st_mode & 0o777) == "0o640"


def test_a_target_another_account_owns_gets_no_commands(host, capsys, monkeypatch):
    monkeypatch.setattr(gen, "APPLY_OWNER", os.getuid() + 1)
    out = edit(capsys, host, access("t", "bob", "ro"))
    assert out["validation"]["testparm_ok"] is True
    assert out["apply"] is None and out["restore"] is None
    assert "not root" in out["apply_blocked"]


@pytest.mark.parametrize("mode", [0o664, 0o646, 0o4644, 0o1644])
def test_an_unsafe_target_mode_gets_no_commands(host, capsys, mode):
    gen.TARGET.chmod(mode)
    out = edit(capsys, host, access("t", "bob", "ro"))
    assert out["apply"] is None and f"{mode:04o}" in out["apply_blocked"]


def test_discard_removes_the_previous_copies_too(host, capsys):
    out = edit(capsys, host, access("t", "bob", "ro"))
    work = Path(out["candidate"]["dir"])
    assert (work / "previous" / "shares.conf").is_file()
    gen.discard(work)
    assert not work.exists()


def test_discard_refuses_a_stranger_in_previous(host, capsys):
    out = edit(capsys, host, access("t", "bob", "ro"))
    work = Path(out["candidate"]["dir"])
    (work / "previous" / "planted").write_text("x")
    with pytest.raises(SystemExit, match="previous/planted"):
        gen.discard(work)
    assert work.exists()


def test_applying_the_candidate_leaves_the_host_in_sync(host, capsys):
    out = edit(capsys, host, access("t", "bob", "ro"))
    shutil.copy(out["candidate"]["matrix"]["path"], host)
    shutil.copy(out["candidate"]["shares_conf"]["path"], gen.TARGET)
    gen.emit_json(host)
    j = json.loads(capsys.readouterr().out)
    assert j["installed"]["in_sync"] is True
    assert j["matrix"]["shares"]["t"]["ro"] == ["bob"]


def test_edit_to_nobody_is_a_finding_without_commands(host, capsys):
    out = edit(capsys, host, access("t", "alice", "none"), access("t", "bob", "none"))
    assert out["validation"]["render_ok"] is False
    assert "grants access to nobody" in out["validation"]["message"]
    assert out["apply"] is None and out["candidate"]["shares_conf"] is None


def test_edit_that_changes_nothing_writes_nothing(host, capsys, tmp_path):
    out = edit(capsys, host, access("t", "alice", "rw"))
    assert out["changed"] is False and out["candidate"] is None and out["apply"] is None
    assert not list(tmp_path.glob(gen.EDIT_PREFIX + "*"))


def test_new_user_is_appended(host, capsys):
    out = edit(capsys, host, access("u", "carol", "rw"))
    assert 'rw = ["alice", "carol"]' in Path(out["candidate"]["matrix"]["path"]).read_text()


@pytest.mark.parametrize("raw", [
    "not json", "[]", '[{"op": "drop-share", "share": "t"}]',
    '[{"op": "set-access", "share": "t", "user": "bob", "access": "admin"}]',
    '[{"op": "set-access", "share": "nope", "user": "bob", "access": "ro"}]',
    '[{"op": "set-access", "share": "t", "user": "", "access": "ro"}]',
])
def test_bad_request_is_a_usage_error(host, raw):
    with pytest.raises(SystemExit) as e:
        gen.emit_edit(host, raw)
    assert str(e.value).startswith("error:")


def test_tomlkit_divergence_is_caught(host, monkeypatch):
    import tomlkit
    real = tomlkit.dumps
    monkeypatch.setattr(tomlkit, "dumps", lambda doc: real(doc).replace('"fs"', '"root"', 1))
    with pytest.raises(gen.ToolError, match="does not parse to the intended change"):
        gen.apply_edits(host.read_text(), [access("t", "bob", "ro")])


def test_discard_removes_only_a_candidate_directory(host, capsys, tmp_path):
    out = edit(capsys, host, access("t", "bob", "ro"))
    work = Path(out["candidate"]["dir"])
    gen.discard(work)
    assert not work.exists()
    with pytest.raises(SystemExit):
        gen.discard(tmp_path)
    other = tmp_path / (gen.EDIT_PREFIX + "x")
    other.mkdir()
    (other / "keep.txt").write_text("")
    with pytest.raises(SystemExit):
        gen.discard(other)
    assert (other / "keep.txt").exists()


@pytest.mark.skipif(not LIVE.is_file(), reason="no live matrix on this host")
def test_edit_on_a_copy_of_the_live_matrix(tmp_path, capsys, monkeypatch):
    """Real smb.conf and shares.conf are read, never written."""
    import tomllib
    monkeypatch.setenv("XDG_RUNTIME_DIR", str(tmp_path))
    m = tmp_path / "live.toml"
    m.write_text(LIVE.read_text())
    name, s = next(iter(tomllib.loads(m.read_text())["shares"].items()))
    user = s["rw"][-1] if len(s["rw"]) > 1 else "probe-user"
    out = edit(capsys, m, access(name, user, "ro"))
    assert out["validation"]["testparm_ok"] is True
    changed = [ln for ln in out["candidate"]["matrix"]["diff"].splitlines()
               if ln[:1] in "+-" and not ln.startswith(("+++", "---"))]
    assert len(changed) <= 4


def test_sweep_removes_old_candidates_and_keeps_young_ones(host, capsys):
    old = Path(edit(capsys, host, access("t", "bob", "ro"))["candidate"]["dir"])
    young = Path(edit(capsys, host, access("t", "bob", "none"))["candidate"]["dir"])
    t = old.stat().st_mtime
    os.utime(old, (t - gen.SWEEP_AGE - 1, t - gen.SWEEP_AGE - 1))
    out = gen.sweep(now=t)
    assert out == {"removed": [str(old)], "young": [str(young)], "refused": []}
    assert not old.exists() and young.exists()


def test_sweep_leaves_a_planted_directory_and_says_why(host, capsys, tmp_path):
    work = Path(edit(capsys, host, access("t", "bob", "ro"))["candidate"]["dir"])
    (work / "planted").write_text("x")
    stranger = tmp_path / (gen.EDIT_PREFIX + "file")
    stranger.write_text("not a directory")
    out = gen.sweep(now=work.stat().st_mtime + 10 * gen.SWEEP_AGE)
    assert out["removed"] == [] and out["young"] == []
    assert {r["dir"] for r in out["refused"]} == {str(work), str(stranger)}
    assert work.exists() and stranger.exists()


def test_sweep_cli_prints_json(host, capsys, tmp_path):
    r = subprocess.run([sys.executable, str(GEN), "--sweep"], capture_output=True, text=True,
                       env={**os.environ, "XDG_RUNTIME_DIR": str(tmp_path)})
    assert r.returncode == 0, r.stderr
    assert json.loads(r.stdout) == {"removed": [], "young": [], "refused": []}
