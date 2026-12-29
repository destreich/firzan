"""Native OS file and folder pickers backed by tkinter."""
import os


def _with_tk_root(fn):
    import tkinter as tk
    from tkinter import filedialog
    root = tk.Tk()
    try:
        root.withdraw()
        try:
            root.attributes("-topmost", True)
        except tk.TclError:
            pass
        chosen = fn(filedialog)
    finally:
        root.destroy()
    return os.path.normpath(chosen) if chosen else None


def pick_folder(initial=None):
    initialdir = initial if initial and os.path.isdir(initial) else None
    return _with_tk_root(lambda fd: fd.askdirectory(initialdir=initialdir))


def pick_games_file(initial=None):
    return pick_file(
        initial,
        "Select a PGN file or SCID 5 database",
        [("PGN files and SCID 5 databases", "*.pgn *.si5"), ("All files", "*.*")],
    )


def pick_file(initial, title, types):
    initialdir = initial if initial and os.path.isdir(initial) else None
    return _with_tk_root(lambda fd: fd.askopenfilename(title=title, initialdir=initialdir, filetypes=types))
