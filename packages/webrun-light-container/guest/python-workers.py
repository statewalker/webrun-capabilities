# The worker a light container runs in its Worker Loader isolate for the `python-workers` engine:
# the runtime's own Python (workerd's Python Workers, Pyodide) instead of the caller's CPython for
# WASI. It is embedded as a string (scripts/build-guest.mjs) and speaks the guest protocol of
# src/container/protocol.ts: `exec(request, mounts)` and `inspect()`.
#
# It holds no capability of its own. A run's file operations go to the mounts' files, functions
# that call back into the parent, one call per operation: synchronous Python (`open`, `os.stat`)
# waits on each through `run_sync` (JSPI). The script sees the mounts only: `open`, `io.open` and
# the `os` file functions are replaced for the run with ones that route a path to its mount (the
# longest mount path that holds it), refuse changes to a read-only mount (EROFS) and turn the
# parent's refusals into Python's errors (`EACCES` is PermissionError). The interpreter's own
# modules stay where Pyodide keeps them. Each run gets a fresh `__main__`; modules a script
# imports from the mounts are dropped after the run.
#
# This routing is not a boundary: it runs in the script's own interpreter, which can reach it. The
# boundary is the parent, which roots each mount's wire and refuses changes to a read-only one
# before a call reaches the capability. The interpreter is one per container and a run can change
# it for the next run of that container (a patched module, an import hook): a container's runs
# trust each other, and runs that must not get a container each. The parent runs them one at a time.
import builtins
import errno
import io
import os
import posixpath
import stat as stat_module
import sys
import time
import traceback

from pyodide.ffi import run_sync, to_js
from workers import WorkerEntrypoint

_ERRNO = {
    name: getattr(errno, name)
    for name in (
        "EACCES", "ENOENT", "EEXIST", "EISDIR", "ENOTDIR", "ENOTEMPTY", "EROFS", "EINVAL",
        "EPERM", "EBUSY", "EFBIG", "EIO", "ENOSYS", "EXDEV",
    )
}
_DEFAULT_MAX_FILE_BYTES = 256 * 1024 * 1024


def _norm(path):
    """An absolute, normalised guest path (`posixpath.normpath` keeps a leading `//`)."""
    return posixpath.normpath("/" + str(path).lstrip("/"))


def _get(value, key, default=None):
    """A member of an RPC argument: Python Workers hand plain objects over as dicts."""
    if isinstance(value, dict):
        return value.get(key, default)
    return getattr(value, key, default)


def _code_of(error):
    text = str(error)
    for part in text.replace(":", " ").split():
        if part in _ERRNO:
            return part
    return "EIO"


def _oserror(code, path, message=None):
    number = _ERRNO.get(code, errno.EIO)
    return OSError(number, message or os.strerror(number), path)


class _Mounts:
    def __init__(self, wires, cwd, max_file_bytes):
        self.mounts = []
        for wire in wires:
            path = _norm(_get(wire, "path")).rstrip("/") or "/"
            root = _get(wire, "root")
            root = _norm(root) if root else "/"
            read_only = bool(_get(wire, "readOnly", False))
            self.mounts.append((path, root, read_only, _get(wire, "files")))
        # Longest mount path first: the most specific mount holds a path.
        self.mounts.sort(key=lambda m: len(m[0]), reverse=True)
        self.cwd = _norm(cwd)
        self.max_file_bytes = max_file_bytes

    def absolute(self, path):
        path = os.fsdecode(path)
        if not path:
            raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), path)
        return _norm(posixpath.join(self.cwd, path))

    def resolve(self, path):
        """(files, path in the mount's files, read-only, guest path) for a guest path."""
        guest = self.absolute(path)
        for mount_path, root, read_only, files in self.mounts:
            if mount_path == "/" or guest == mount_path or guest.startswith(mount_path + "/"):
                inner = guest[len(mount_path):] if mount_path != "/" else guest
                inner = _norm(posixpath.join(root, inner.lstrip("/")))
                return files, inner, read_only, guest
        raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), guest)

    def mount_points_under(self, guest):
        """The names of mount points directly inside a guest folder (a layer at /layers/lib)."""
        names = set()
        prefix = guest.rstrip("/") + "/"
        for mount_path, _, _, _ in self.mounts:
            if mount_path != "/" and mount_path.startswith(prefix):
                names.add(mount_path[len(prefix):].split("/")[0])
        return names

    def call(self, guest, method, *args):
        try:
            return run_sync(_get(method[0], method[1])(*args))
        except OSError:
            raise
        except Exception as error:  # a refusal from the parent: its message starts with the code
            raise _oserror(_code_of(error), guest, str(error)) from None

    # The operations, by guest path.

    def stats(self, path):
        files, inner, _, guest = self.resolve(path)
        found = self.call(guest, (files, "stats"), inner)
        if found is None and (self.mount_points_under(guest) or any(m[0] == guest for m in self.mounts)):
            # A mount point, or a folder on the way to one, is a folder whatever the files hold.
            return {"kind": "directory"}
        return None if found is None else _plain(found)

    def require(self, path):
        found = self.stats(path)
        if found is None:
            raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), self.absolute(path))
        return found

    def read(self, path):
        files, inner, _, guest = self.resolve(path)
        found = self.require(path)
        if found.get("kind") == "directory":
            raise IsADirectoryError(errno.EISDIR, os.strerror(errno.EISDIR), guest)
        data = self.call(guest, (files, "read"), inner, 0, float(2**53 - 1))
        return bytes(data.to_py()) if hasattr(data, "to_py") else bytes(data)

    def writable(self, path):
        files, inner, read_only, guest = self.resolve(path)
        if read_only:
            raise _oserror("EROFS", guest)
        return files, inner, guest

    def write(self, path, data):
        files, inner, guest = self.writable(path)
        if len(data) > self.max_file_bytes:
            raise _oserror("EFBIG", guest)
        self.call(guest, (files, "write"), inner, to_js(memoryview(bytes(data))))

    def listdir(self, path):
        files, inner, _, guest = self.resolve(path)
        found = self.require(path)
        if found.get("kind") != "directory":
            raise NotADirectoryError(errno.ENOTDIR, os.strerror(errno.ENOTDIR), guest)
        entries = self.call(guest, (files, "list"), inner, False)
        names = {str(_plain(entry)["name"]) for entry in entries}
        return sorted(names | self.mount_points_under(guest))

    def mkdir(self, path):
        files, inner, guest = self.writable(path)
        if self.stats(path) is not None:
            raise FileExistsError(errno.EEXIST, os.strerror(errno.EEXIST), guest)
        parent = posixpath.dirname(guest)
        if parent != guest:
            above = self.stats(parent)
            if above is None:
                raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), guest)
        self.call(guest, (files, "mkdir"), inner)

    def remove(self, path, directory):
        files, inner, guest = self.writable(path)
        found = self.require(path)
        if directory and found.get("kind") != "directory":
            raise NotADirectoryError(errno.ENOTDIR, os.strerror(errno.ENOTDIR), guest)
        if not directory and found.get("kind") == "directory":
            raise IsADirectoryError(errno.EISDIR, os.strerror(errno.EISDIR), guest)
        if directory and self.listdir(path):
            raise OSError(errno.ENOTEMPTY, os.strerror(errno.ENOTEMPTY), guest)
        if not self.call(guest, (files, "remove"), inner):
            raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), guest)

    def rename(self, source, target):
        files, inner, guest = self.writable(source)
        target_files, target_inner, _ = self.writable(target)
        if target_files is not files:
            raise _oserror("EXDEV", guest)
        self.require(source)
        if not self.call(guest, (files, "move"), inner, target_inner):
            raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), guest)


def _plain(value):
    return value.to_py() if hasattr(value, "to_py") else value


def _stat_result(found):
    now = int(time.time())
    if found.get("kind") == "directory":
        mode, size, mtime = stat_module.S_IFDIR | 0o755, 0, now
    else:
        mode = stat_module.S_IFREG | 0o644
        size = int(found.get("size") or 0)
        mtime = int((found.get("lastModified") or now * 1000) / 1000)
    return os.stat_result((mode, 0, 0, 1, 0, 0, size, mtime, mtime, mtime))


class _DirEntry:
    def __init__(self, folder, name, fs):
        self.name = name
        self.path = posixpath.join(folder, name) if isinstance(folder, str) else name
        self._fs = fs
        self._stat = None

    def _found(self):
        if self._stat is None:
            self._stat = self._fs.require(self.path)
        return self._stat

    def is_dir(self, follow_symlinks=True):
        return self._found().get("kind") == "directory"

    def is_file(self, follow_symlinks=True):
        return self._found().get("kind") == "file"

    def is_symlink(self):
        return False

    def stat(self, follow_symlinks=True):
        return _stat_result(self._found())

    def inode(self):
        return 0

    def __fspath__(self):
        return self.path

    def __repr__(self):
        return f"<DirEntry {self.name!r}>"


class _Scandir:
    def __init__(self, entries):
        self._entries = iter(entries)

    def __iter__(self):
        return self

    def __next__(self):
        return next(self._entries)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def close(self):
        self._entries = iter(())


class _WriteBuffer(io.BytesIO):
    """A file opened for writing: written back in one call when it is closed (or flushed)."""

    def __init__(self, fs, path, initial=b"", position_end=False):
        super().__init__(initial)
        if position_end:
            self.seek(0, io.SEEK_END)
        self._fs = fs
        self._path = path
        self.name = path

    def flush(self):
        super().flush()
        if not self.closed:
            self._fs.write(self._path, self.getvalue())

    def close(self):
        if not self.closed:
            self._fs.write(self._path, self.getvalue())
        super().close()


def _patched(fs):
    """The functions a run sees in place of the interpreter's own, routed to the mounts."""

    def open_(file, mode="r", buffering=-1, encoding=None, errors=None, newline=None,
              closefd=True, opener=None):
        if isinstance(file, int):
            return _real["open"](file, mode, buffering, encoding, errors, newline, closefd, opener)
        guest = fs.absolute(file)
        binary = "b" in mode
        kind = mode.replace("b", "").replace("t", "")
        plus = "+" in kind
        kind = kind.replace("+", "")
        if kind != "r" or plus:
            # A change to a read-only mount is refused before anything is opened.
            fs.writable(guest)
        if kind == "r":
            data = fs.read(guest)
            raw = _WriteBuffer(fs, guest, data) if plus else io.BytesIO(data)
        elif kind in ("w", "x"):
            if kind == "x" and fs.stats(guest) is not None:
                raise FileExistsError(errno.EEXIST, os.strerror(errno.EEXIST), guest)
            found = fs.stats(guest)
            if found is not None and found.get("kind") == "directory":
                raise IsADirectoryError(errno.EISDIR, os.strerror(errno.EISDIR), guest)
            if fs.stats(posixpath.dirname(guest)) is None:
                raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), guest)
            raw = _WriteBuffer(fs, guest)
            fs.write(guest, b"")
        elif kind == "a":
            found = fs.stats(guest)
            initial = fs.read(guest) if found is not None else b""
            if found is None and fs.stats(posixpath.dirname(guest)) is None:
                raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), guest)
            raw = _WriteBuffer(fs, guest, initial, position_end=True)
        else:
            raise ValueError(f"invalid mode: '{mode}'")
        raw.name = os.fsdecode(file)
        if binary:
            return raw
        text = io.TextIOWrapper(raw, encoding=encoding or "utf-8", errors=errors,
                                newline=newline, write_through=True)
        text.mode = mode
        return text

    def stat(path, *, dir_fd=None, follow_symlinks=True):
        if isinstance(path, int):
            return _real["stat"](path)
        return _stat_result(fs.require(path))

    def listdir(path="."):
        return fs.listdir(path)

    def scandir(path="."):
        folder = fs.absolute(path) if not isinstance(path, bytes) else path
        shown = path if isinstance(path, str) else folder
        return _Scandir([_DirEntry(shown, name, fs) for name in fs.listdir(path)])

    def mkdir(path, mode=0o777, *, dir_fd=None):
        fs.mkdir(path)

    def remove(path, *, dir_fd=None):
        fs.remove(path, directory=False)

    def rmdir(path, *, dir_fd=None):
        fs.remove(path, directory=True)

    def rename(source, target, *, src_dir_fd=None, dst_dir_fd=None):
        fs.rename(source, target)

    def chdir(path):
        found = fs.require(path)
        if found.get("kind") != "directory":
            raise NotADirectoryError(errno.ENOTDIR, os.strerror(errno.ENOTDIR), fs.absolute(path))
        fs.cwd = fs.absolute(path)

    def getcwd():
        return fs.cwd

    def access(path, mode, *, dir_fd=None, effective_ids=False, follow_symlinks=True):
        try:
            return fs.stats(path) is not None
        except OSError:
            return False

    return {
        (builtins, "open"): open_,
        (io, "open"): open_,
        (os, "stat"): stat,
        (os, "lstat"): stat,
        (os, "listdir"): listdir,
        (os, "scandir"): scandir,
        (os, "mkdir"): mkdir,
        (os, "remove"): remove,
        (os, "unlink"): remove,
        (os, "rmdir"): rmdir,
        (os, "rename"): rename,
        (os, "replace"): rename,
        (os, "chdir"): chdir,
        (os, "getcwd"): getcwd,
        (os, "access"): access,
    }


_real = {"open": builtins.open, "stat": os.stat}


class _MountFinder:
    """Imports modules from the mounts (`sys.path` entries under a mount), through the files."""

    def __init__(self, fs):
        self.fs = fs

    def find_spec(self, name, path=None, target=None):
        import importlib.util

        leaf = name.rpartition(".")[2]
        for entry in (path if path is not None else sys.path):
            entry = os.fsdecode(entry) if entry else self.fs.cwd
            if not entry.startswith("/") and entry != "":
                entry = self.fs.absolute(entry)
            if entry.startswith("/lib/") or entry.startswith("/session/") or entry == "/lib":
                continue
            for candidate, package in ((posixpath.join(entry, leaf, "__init__.py"), True),
                                       (posixpath.join(entry, leaf + ".py"), False)):
                try:
                    found = self.fs.stats(candidate)
                except OSError:
                    found = None
                if found is not None and found.get("kind") == "file":
                    loader = _MountLoader(self.fs, candidate)
                    return importlib.util.spec_from_file_location(
                        name, candidate, loader=loader,
                        submodule_search_locations=[posixpath.dirname(candidate)] if package else None,
                    )
        return None


class _MountLoader:
    def __init__(self, fs, path):
        self.fs = fs
        self.path = path

    def create_module(self, spec):
        return None

    def exec_module(self, module):
        source = self.fs.read(self.path)
        exec(compile(source, self.path, "exec"), module.__dict__)


def _run(request, wires):
    request = _plain(request)
    argv = [str(a) for a in _get(request, "argv", [])]
    cwd = str(_get(request, "cwd") or "/")
    stdin = _get(request, "stdin")
    stdin = bytes(stdin.to_py()) if stdin is not None and hasattr(stdin, "to_py") else bytes(stdin or b"")
    limit = _get(request, "maxFileBytes")
    fs = _Mounts(wires, cwd, int(limit) if limit is not None else _DEFAULT_MAX_FILE_BYTES)
    env = _plain(_get(request, "env")) or {}

    out, err = io.StringIO(), io.StringIO()
    saved = {key: getattr(*key) for key in _patched(fs)}
    saved_streams = (sys.stdout, sys.stderr, sys.stdin, sys.argv, list(sys.path), dict(os.environ))
    modules_before = set(sys.modules)
    finder = _MountFinder(fs)
    exit_code = 0
    try:
        sys.stdout, sys.stderr = out, err
        sys.stdin = io.TextIOWrapper(io.BytesIO(stdin), encoding="utf-8")
        os.environ.clear()
        os.environ.update({str(k): str(v) for k, v in dict(env).items()})
        for (owner, name), function in _patched(fs).items():
            setattr(owner, name, function)
        sys.meta_path.insert(0, finder)
        exit_code = _main(argv, fs)
    except SystemExit as stop:
        code = stop.code
        if code is None:
            exit_code = 0
        elif isinstance(code, int):
            exit_code = code
        else:
            print(code, file=sys.stderr)
            exit_code = 1
    except BaseException:
        traceback.print_exc()
        exit_code = 1
    finally:
        for (owner, name), function in saved.items():
            setattr(owner, name, function)
        if finder in sys.meta_path:
            sys.meta_path.remove(finder)
        sys.stdout, sys.stderr, sys.stdin, sys.argv = saved_streams[:4]
        sys.path[:] = saved_streams[4]
        os.environ.clear()
        os.environ.update(saved_streams[5])
        for name in set(sys.modules) - modules_before:
            del sys.modules[name]
    return {"exitCode": exit_code, "stdout": out.getvalue(), "stderr": err.getvalue()}


def _main(argv, fs):
    """`python -c code`, `python -m module` or `python script.py` (options before them skipped)."""
    import runpy

    args = argv[1:]
    while args and args[0].startswith("-") and args[0] not in ("-c", "-m", "-"):
        args = args[1:]
    if not args or args[0] == "-":
        code = sys.stdin.read()
        sys.argv = ["-"] + args[1:]
        exec(compile(code, "<stdin>", "exec"), {"__name__": "__main__"})
        return 0
    if args[0] == "-c":
        if len(args) < 2:
            raise SystemExit("Argument expected for the -c option")
        sys.argv = ["-c"] + args[2:]
        sys.path.insert(0, "")
        exec(compile(args[1], "<string>", "exec"), {"__name__": "__main__"})
        return 0
    if args[0] == "-m":
        if len(args) < 2:
            raise SystemExit("Argument expected for the -m option")
        sys.argv = [args[1]] + args[2:]
        sys.path.insert(0, fs.cwd)
        runpy.run_module(args[1], run_name="__main__", alter_sys=True)
        return 0
    script = fs.absolute(args[0])
    sys.argv = [args[0]] + args[1:]
    sys.path.insert(0, posixpath.dirname(script))
    try:
        source = fs.read(script)
    except OSError as error:
        print(f"python: can't open file {script!r}: [Errno {error.errno}] {error.strerror}",
              file=sys.stderr)
        return 2
    exec(compile(source, script, "exec"), {"__name__": "__main__", "__file__": script})
    return 0


class Default(WorkerEntrypoint):
    async def exec(self, request, mounts):
        result = _run(request, list(mounts))
        return to_js(
            {"exitCode": result["exitCode"], "stdout": result["stdout"],
             "stderr": result["stderr"], "writeBackErrors": []},
            dict_converter=_js_object,
        )

    async def inspect(self):
        from js import Object, fetch

        try:
            names = list(Object.keys(self.env)) if self.env is not None else []
        except Exception:
            names = []
        try:
            await fetch("https://example.com/")
            network = "reached https://example.com/"
        except Exception as error:
            network = f"refused: {error}"
        return to_js({"env": names, "network": network, "jspi": True}, dict_converter=_js_object)


def _js_object(entries):
    from js import Object

    return Object.fromEntries(to_js(entries))
