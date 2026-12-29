"""Native OS file and folder pickers backed by tkinter."""
import os


def pick_folder(initial=None):
    import tkinter as tk
    from tkinter import filedialog
    root = tk.Tk()
    root.withdraw()
    try:
        root.attributes("-topmost", True)
    except tk.TclError:
        pass
    chosen = filedialog.askdirectory(initialdir=initial if initial and os.path.isdir(initial) else None)
    root.destroy()
    return os.path.normpath(chosen) if chosen else None


def pick_games_file(initial=None):
    return pick_file(
        initial,
        "Select a PGN file or SCID 5 database",
        [("PGN files and SCID 5 databases", "*.pgn *.si5"), ("All files", "*.*")],
    )


def pick_file(initial, title, types):
    import tkinter as tk
    from tkinter import filedialog
    root = tk.Tk()
    root.withdraw()
    try:
        root.attributes("-topmost", True)
    except tk.TclError:
        pass
    chosen = filedialog.askopenfilename(
        title=title,
        initialdir=initial if initial and os.path.isdir(initial) else None,
        filetypes=types,
    )
    root.destroy()
    return os.path.normpath(chosen) if chosen else None
