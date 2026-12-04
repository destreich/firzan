// Minimal native Windows GUI launcher for SCID Drills.
// Compiled with Windows' built-in .NET csc.exe with assets\scid-drills.ico embedded
// so Windows 11 Taskbar / Start / Desktop pins show the Bishop icon and launch reliably.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Forms;

static class Launcher
{
    static string FindPythonW(string baseDir)
    {
        // 1. A project-local virtual environment wins (has exactly this app's dependencies)
        foreach (string venv in new[] { ".venv", "venv" })
        {
            string p = Path.Combine(baseDir, venv, "Scripts", "pythonw.exe");
            if (File.Exists(p)) return p;
        }

        // 2. pythonw.exe on PATH, then the py launcher's windowless variant
        string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (string exe in new[] { "pythonw.exe", "pyw.exe" })
        {
            foreach (string dir in pathEnv.Split(Path.PathSeparator))
            {
                if (string.IsNullOrWhiteSpace(dir)) continue;
                try
                {
                    string p = Path.Combine(dir.Trim().Trim('"'), exe);
                    if (File.Exists(p)) return p;
                }
                catch (ArgumentException)
                {
                    // Malformed PATH entry: skip it
                }
            }
        }

        // 3. Newest per-user install under %LOCALAPPDATA%\Programs\Python (by version, not by name:
        //    a plain string sort would rank Python39 above Python314)
        string localPy = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Programs", "Python"
        );
        if (Directory.Exists(localPy))
        {
            var candidates = new List<KeyValuePair<Version, string>>();
            foreach (string d in Directory.GetDirectories(localPy, "Python*"))
            {
                string p = Path.Combine(d, "pythonw.exe");
                if (File.Exists(p)) candidates.Add(new KeyValuePair<Version, string>(ParsePythonDirVersion(Path.GetFileName(d)), p));
            }
            candidates.Sort((a, b) => b.Key.CompareTo(a.Key));
            if (candidates.Count > 0) return candidates[0].Value;
        }
        return null;
    }

    // "Python314" -> 3.14, "Python39-32" -> 3.9, "Python3" -> 3.0
    static Version ParsePythonDirVersion(string name)
    {
        Match m = Regex.Match(name, @"^Python(\d)(\d*)", RegexOptions.IgnoreCase);
        if (!m.Success) return new Version(0, 0);
        int major = int.Parse(m.Groups[1].Value);
        int minor = m.Groups[2].Value.Length > 0 ? int.Parse(m.Groups[2].Value) : 0;
        return new Version(major, minor);
    }

    // Quote one argument per the Windows CommandLineToArgvW rules
    static string QuoteArg(string arg)
    {
        if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0) return arg;
        var sb = new StringBuilder("\"");
        int backslashes = 0;
        foreach (char c in arg)
        {
            if (c == '\\')
            {
                backslashes++;
                continue;
            }
            if (c == '"')
            {
                sb.Append('\\', backslashes * 2 + 1);
            }
            else
            {
                sb.Append('\\', backslashes);
            }
            backslashes = 0;
            sb.Append(c);
        }
        sb.Append('\\', backslashes * 2);
        sb.Append('"');
        return sb.ToString();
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

        string pythonw = FindPythonW(baseDir);
        if (pythonw == null)
        {
            MessageBox.Show(
                "Could not find pythonw.exe in a project .venv, on PATH, or in %LOCALAPPDATA%\\Programs\\Python.",
                "SCID Drills",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error
            );
            return 1;
        }

        var parts = new List<string> { QuoteArg(script) };
        foreach (string a in args) parts.Add(QuoteArg(a));
        var psi = new ProcessStartInfo
        {
            FileName = pythonw,
            Arguments = string.Join(" ", parts),
            WorkingDirectory = baseDir,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        Process.Start(psi);
        return 0;
    }
}
