"""Double-click launcher for SCID Drills (native desktop window, no console)."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "src"))

import app  # noqa: E402

app.main()
