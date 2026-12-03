// Minimal native Windows GUI launcher for SCID Drills.
// Compiled with Windows' built-in .NET csc.exe with assets\scid-drills.ico embedded
// so Windows 11 Taskbar / Start / Desktop pins show the Bishop icon and launch reliably.
using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

static class Launcher
{
    static string FindPythonW()
    {
        // 1. Check PATH for pythonw.exe, pyw.exe, or pythonw.exe beside python.exe
        string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (string dir in pathEnv.Split(Path.PathSeparator))
        {
            if (string.IsNullOrWhiteSpace(dir)) continue;
            string p = Path.Combine(dir.Trim(), "pythonw.exe");
            if (File.Exists(p)) return p;
        }
        foreach (string dir in pathEnv.Split(Path.PathSeparator))
        {
            if (string.IsNullOrWhiteSpace(dir)) continue;
            string p = Path.Combine(dir.Trim(), "pyw.exe");
            if (File.Exists(p)) return p;
        }
        // 2. Check standard per-user Python installs under %LOCALAPPDATA%\Programs\Python
        string localPy = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Programs", "Python"
        );
        if (Directory.Exists(localPy))
        {
            string[] dirs = Directory.GetDirectories(localPy, "Python*");
            Array.Sort(dirs);
            Array.Reverse(dirs);
            foreach (string d in dirs)
            {
                string p = Path.Combine(d, "pythonw.exe");
                if (File.Exists(p)) return p;
            }
        }
        return null;
    }

    [STAThread]
    static int Main(string[] args)
    {
        string baseDir = AppDomain.CurrentDomain.BaseDirectory;
        string script = Path.Combine(baseDir, "SCID Drills.pyw");
        if (!File.Exists(script))
        {
            MessageBox.Show(
                "Could not find 'SCID Drills.pyw' next to SCID Drills.exe:\n" + script,
                "SCID Drills",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error
            );
            return 1;
        }

        string pythonw = FindPythonW();
        if (pythonw == null)
        {
            MessageBox.Show(
                "Could not find pythonw.exe on PATH or in %LOCALAPPDATA%\\Programs\\Python.",
                "SCID Drills",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error
            );
            return 1;
        }

        string extraArgs = args.Length > 0 ? " " + string.Join(" ", args) : "";
        var psi = new ProcessStartInfo
        {
            FileName = pythonw,
            Arguments = "\"" + script + "\"" + extraArgs,
            WorkingDirectory = baseDir,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        Process.Start(psi);
        return 0;
    }
}
