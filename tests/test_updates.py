"""Whether this copy of the app is behind GitHub: two clones of a repository, as on two PCs."""
import os
import subprocess
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "src"))

import server  # noqa: E402
import updates  # noqa: E402

GIT = updates.find_git()
NOTHING = {"behind": 0, "ahead": 0, "uncommitted": False, "launcher": False, "packages": False}


@unittest.skipUnless(GIT, "git isn't installed")
class TwoClones(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = tmp.name
        self.git(self.tmp, "init", "--quiet", "--bare", "-b", "main", "github")
        self.home, self.travel = self.clone("home"), self.clone("travel")
        self.commit(self.home, "README.md")
        self.git(self.home, "push", "--quiet", "-u", "origin", "HEAD:main")
        self.git(self.travel, "pull", "--quiet", "origin", "main")
        self.git(self.travel, "branch", "--quiet", "-u", "origin/main")

    def git(self, folder, *args):
        subprocess.run([GIT, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
                        *args], cwd=folder, check=True, capture_output=True, stdin=subprocess.DEVNULL)

    def clone(self, name):
        self.git(self.tmp, "clone", "--quiet", "github", name)
        folder = os.path.join(self.tmp, name)
        self.git(folder, "symbolic-ref", "HEAD", "refs/heads/main")
        return folder

    def write(self, folder, name):
        path = os.path.join(folder, *name.split("/"))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "a", encoding="utf-8") as f:
            f.write("more\n")

    def commit(self, folder, *names):
        for name in names:
            self.write(folder, name)
        self.git(folder, "add", "-A")
        self.git(folder, "commit", "--quiet", "-m", "Change")

    def test_up_to_date(self):
        self.assertEqual(updates.look(self.travel), NOTHING)

    def test_behind_after_a_push_elsewhere(self):
        self.commit(self.home, "src/app.py")
        self.assertEqual(updates.look(self.travel), NOTHING)   # it isn't pushed yet
        self.assertEqual(updates.look(self.home), {**NOTHING, "ahead": 1})
        self.commit(self.home, "src/app.py")
        self.git(self.home, "push", "--quiet")
        self.assertEqual(updates.look(self.travel), {**NOTHING, "behind": 2})
        with open(os.path.join(self.travel, "README.md"), encoding="utf-8") as f:
            self.assertEqual(f.read(), "more\n")
        self.assertFalse(os.path.exists(os.path.join(self.travel, "src")))   # nothing was pulled

    def test_what_a_pull_leaves_to_do(self):
        self.commit(self.home, "src/launcher.cs", "requirements.txt")
        self.git(self.home, "push", "--quiet")
        self.commit(self.travel, "Build Launcher.ps1")   # only what comes in counts, not what is here
        self.write(self.travel, "README.md")
        self.assertEqual(updates.look(self.travel),
                         {"behind": 1, "ahead": 1, "uncommitted": True, "launcher": True, "packages": True})
        self.git(self.home, "pull", "--quiet")
        self.assertEqual(updates.look(self.home), NOTHING)

    def test_an_untracked_file_is_not_unfinished_work(self):
        self.write(self.travel, "notes.txt")
        self.assertEqual(updates.look(self.travel), NOTHING)

    def test_silent_when_it_cannot_tell(self):
        self.assertIsNone(updates.look(self.travel, find=lambda: None))
        self.assertIsNone(updates.look(self.travel, find=lambda: os.path.join(self.tmp, "no-git.exe")))
        self.assertIsNone(updates.look(self.tmp))   # a download, not a clone
        self.commit(self.home, "src/app.py")
        self.git(self.home, "push", "--quiet")
        self.git(self.travel, "remote", "set-url", "origin", os.path.join(self.tmp, "gone"))
        self.assertIsNone(updates.look(self.travel))   # out of reach
        self.git(self.home, "switch", "--quiet", "-c", "idea")
        self.assertIsNone(updates.look(self.home))   # a branch that isn't on GitHub


class Telling(unittest.TestCase):
    def check(self, found):
        told = threading.Event()
        check = updates.UpdateCheck(on_news=told.set, look=lambda: found)
        self.assertIsNone(check.status())
        check.start().join(5)
        return check.status(), told.is_set()

    def test_only_when_there_is_something_to_say(self):
        for found in (None, NOTHING, {**NOTHING, "uncommitted": True}):
            self.assertEqual(self.check(found), (None, False))
        for found in ({**NOTHING, "behind": 1}, {**NOTHING, "ahead": 1}):
            self.assertEqual(self.check(found), (found, True))

    def test_looking_until_it_is_known(self):
        go = threading.Event()
        check = updates.UpdateCheck(on_news=self.fail, look=lambda: go.wait(5) and None)
        thread = check.start()
        self.assertEqual(check.status(), {"looking": True})
        go.set()
        thread.join(5)
        self.assertIsNone(check.status())

    def test_the_page_gets_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = server.AppState(
                settings_path=os.path.join(tmp, "settings.json"), progress_path=os.path.join(tmp, "progress.json"),
                sync_state_path=os.path.join(tmp, "sync_state.json"))
            self.assertIsNone(app.desktop_status()["updates"])
            before, found = app.revision, {**NOTHING, "behind": 3}
            app.updates = updates.UpdateCheck(on_news=app.bump_revision, look=lambda: found)
            app.updates.start().join(5)
            self.assertEqual(app.desktop_status()["updates"], found)
            self.assertGreater(app.revision, before)


if __name__ == "__main__":
    unittest.main()
