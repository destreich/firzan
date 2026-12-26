"""Whether this copy of the app is behind GitHub, or has work that isn't there yet: for whoever works on
the app on more than one PC.

It looks once, in the background, when the app starts. `git fetch` only learns what is new; pulling is
left to you, as there may be unfinished work here. Nothing is said when it can't tell: no git, a copy
that isn't a clone, a branch that isn't on GitHub, no connection, or a sign-in that git would ask for.
"""
import os
import shutil
import subprocess
import threading

import common

FETCH_TIMEOUT_S = 30
GIT_TIMEOUT_S = 10
# What a pull doesn't bring up to date by itself
LAUNCHER_FILES = {"src/launcher.cs", "assets/firzan.ico", "Build Launcher.ps1"}
PACKAGE_FILES = {"requirements.txt"}
# git must fail rather than ask for a password: nobody would see the question, or it would pop up unasked
QUIET = {"GIT_TERMINAL_PROMPT": "0", "GCM_INTERACTIVE": "never", "GIT_OPTIONAL_LOCKS": "0"}
_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def find_git():
    """The git program, or None when it isn't installed."""
    exe = shutil.which("git")
    if exe:
        return exe
    path = os.path.join(os.environ.get("ProgramFiles") or r"C:\Program Files", "Git", "cmd", "git.exe")
    return path if os.path.isfile(path) else None


def look(folder=common.PROJECT_DIR, find=find_git):
    """How the clone in `folder` compares with its branch on GitHub, or None when that can't be told:
    {"behind", "ahead": commits, "uncommitted": bool, "launcher", "packages": what a pull leaves to do}"""
    exe = find()
    if not exe or not os.path.exists(os.path.join(folder, ".git")):
        return None

    def git(*args, timeout=GIT_TIMEOUT_S, keep=True):
        # Without pipes for `fetch`: a helper it started could hold them open past the timeout
        out = subprocess.PIPE if keep else subprocess.DEVNULL
        return subprocess.run(
            [exe, *args], cwd=folder, env={**os.environ, **QUIET}, stdin=subprocess.DEVNULL, stdout=out,
            stderr=subprocess.DEVNULL, text=True, encoding="utf-8", errors="replace", timeout=timeout,
            creationflags=_NO_WINDOW, check=True).stdout

    try:
        git("rev-parse", "@{upstream}")   # fails when the branch isn't on GitHub
        git("fetch", "--quiet", timeout=FETCH_TIMEOUT_S, keep=False)
        ahead, behind = map(int, git("rev-list", "--left-right", "--count", "HEAD...@{upstream}").split())
        coming = set(git("-c", "core.quotePath=false", "diff", "--name-only", "HEAD...@{upstream}").splitlines())
        uncommitted = bool(git("status", "--porcelain", "--untracked-files=no").strip())
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    return {"behind": behind, "ahead": ahead, "uncommitted": uncommitted,
            "launcher": bool(coming & LAUNCHER_FILES), "packages": bool(coming & PACKAGE_FILES)}


class UpdateCheck:
    """Looks once, in the background. `on_news()` is called if there is something to say."""

    def __init__(self, on_news, look=look):
        self._on_news, self._look = on_news, look
        self._found, self._looking = None, False

    def start(self):
        self._looking = True
        thread = threading.Thread(target=self._run, name="update-check", daemon=True)
        thread.start()
        return thread

    def _run(self):
        try:
            found = self._look()
            if found and (found["behind"] or found["ahead"]):
                self._found = found
        finally:
            self._looking = False
        if self._found:
            self._on_news()

    def status(self):
        """What `look` found, or None when there is nothing to say. {"looking": True} until that is known."""
        return {"looking": True} if self._looking else self._found
