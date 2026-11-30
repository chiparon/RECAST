using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;

// Compile into <experiment>/runner. The benchmark host supplies the image,
// source probe path and scratch directory through its worker environment.
class ContainerPython {
    const string IntegrationBootstrap = "import os, runpy, sys; root = os.getcwd(); src = os.path.join(root, 'src'); sys.path[:0] = [root] + ([src] if os.path.isdir(src) else []); runpy.run_path(sys.argv[1], run_name=\"__main__\")";
    static string Quote(string arg) {
        var quoted = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in arg) {
            if (c == '\\') { slashes++; continue; }
            quoted.Append('\\', c == '"' ? slashes * 2 + 1 : slashes);
            quoted.Append(c);
            slashes = 0;
        }
        quoted.Append('\\', slashes * 2);
        return quoted.Append('"').ToString();
    }

    static bool SamePath(string left, string right) {
        return String.Equals(left, right, StringComparison.OrdinalIgnoreCase);
    }

    static bool Inside(string path, string root) {
        return SamePath(path, root) ||
            path.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    }

    static int Failure(string message, int code) {
        Console.Error.WriteLine("RECAST_PYTHON_ENVIRONMENT_ERROR: " + message);
        return code;
    }

    static int Main(string[] args) {
        string self = Assembly.GetExecutingAssembly().Location;
        string experiment = Directory.GetParent(Path.GetDirectoryName(self)).FullName;
        string scratch = Environment.GetEnvironmentVariable("RECAST_BENCH_SCRATCH");
        string image = Environment.GetEnvironmentVariable("RECAST_BENCH_PYTHON_IMAGE");
        string docker = Environment.GetEnvironmentVariable("RECAST_BENCH_DOCKER");
        if (String.IsNullOrEmpty(scratch) || String.IsNullOrEmpty(image) || image.StartsWith("-") ||
            String.IsNullOrEmpty(docker))
            return Failure("Missing or invalid benchmark launcher configuration.", 97);
        scratch = new DirectoryInfo(Path.GetFullPath(scratch)).FullName.TrimEnd('\\', '/');

        bool probe = args.Length == 5 && args[0] == "-I" && args[1] == "-B" && args[2] == "-c" &&
            args[3].Contains("'executable':sys.executable") && Path.GetFileName(args[4]) == "pyproject.toml";
        bool integrationProbe = args.Length > 0 && args[0] == "--recast-integration-probe";
        var directory = new DirectoryInfo(probe ? Path.GetDirectoryName(Path.GetFullPath(args[4])) :
            Environment.CurrentDirectory);
        var project = directory;
        string registered = Environment.GetEnvironmentVariable("RECAST_INTEGRATION_PROJECT_ROOT");
        if (!String.IsNullOrEmpty(registered) && Inside(directory.FullName, Path.GetFullPath(registered))) {
            project = new DirectoryInfo(Path.GetFullPath(registered));
        }

        Guid id;
        var parent = project.Parent;
        bool generated = project.Name == "project" && parent != null && Guid.TryParse(parent.Name, out id) &&
            parent.Parent != null && SamePath(parent.Parent.FullName, Path.Combine(experiment, "host", "project-pipelines"));
        bool verification = project.Name.StartsWith("recast-verification-", StringComparison.Ordinal) &&
            parent != null && SamePath(parent.FullName, scratch);
        bool integration = !String.IsNullOrEmpty(registered) && SamePath(project.FullName, Path.GetFullPath(registered)) &&
            project.Name.StartsWith("project-", StringComparison.Ordinal) && parent != null &&
            parent.Name.StartsWith("recast-integration-review-", StringComparison.Ordinal) &&
            parent.Parent != null && SamePath(parent.Parent.FullName, scratch);
        string probeRoot = Environment.GetEnvironmentVariable("RECAST_BENCH_PYTHON_PROBE_ROOT");
        bool sourceProbe = probe && !String.IsNullOrEmpty(probeRoot) &&
            SamePath(project.FullName, Path.GetFullPath(probeRoot)) &&
            Inside(project.FullName, Path.Combine(experiment, "input"));
        if (!(generated || verification || integration || sourceProbe))
            return Failure("The current directory is not a registered benchmark project.", 97);
        for (DirectoryInfo d = directory; d != null; d = d.Parent) {
            if (!d.Exists || (d.Attributes & FileAttributes.ReparsePoint) != 0)
                return Failure("Unsafe benchmark project path.", 96);
        }

        string root = project.FullName;
        if (integrationProbe) {
            if (!integration || !SamePath(directory.FullName, root) || args.Length != 2 || !Path.IsPathRooted(args[1]))
                return Failure("Invalid integration probe invocation.", 96);
            string script = Path.GetFullPath(args[1]);
            string scriptDir = Path.Combine(root, ".recast-integration-probe");
            var scriptInfo = new FileInfo(script);
            var directoryInfo = new DirectoryInfo(scriptDir);
            if (!SamePath(scriptInfo.DirectoryName, scriptDir) || !Regex.IsMatch(scriptInfo.Name, @"\A[a-zA-Z0-9_-]+\.py\z") ||
                !directoryInfo.Exists || (directoryInfo.Attributes & FileAttributes.ReparsePoint) != 0 ||
                !scriptInfo.Exists || (scriptInfo.Attributes & FileAttributes.ReparsePoint) != 0)
                return Failure("Invalid integration probe path.", 96);
            args = new[] { "-I", "-B", "-c", IntegrationBootstrap, script };
        }
        if (root.IndexOfAny(new [] { ',', '"' }) >= 0)
            return Failure("The benchmark project path contains an unsupported bind-mount delimiter.", 96);
        string workdir = "/project" + directory.FullName.Substring(root.Length).Replace('\\', '/');
        var cli = new List<string> { "run", "--rm", "-i", "--pull", "never", "--network", "none",
            "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "64",
            "--cpus", "2", "--memory", "2g", "--tmpfs", "/tmp:rw,noexec,nosuid,size=512m",
            "--user", "65534:65534", "--mount", "type=bind,source="+root+",target=/project"+((probe || integrationProbe) ? ",readonly" : ""),
            "--workdir", workdir, "--env", "HOME=/tmp", "--env", "PYTHONDONTWRITEBYTECODE=1",
            "--entrypoint", integrationProbe ? "timeout" : "python", image };
        if (integrationProbe) cli.AddRange(new[] { "--kill-after=3s", "90s", "python" });
        foreach (string arg in args) {
            string mapped = arg.Replace(root, "/project").Replace(root.Replace('\\','/'), "/project");
            if (mapped.StartsWith("/project") || (mapped.StartsWith("--") && mapped.Contains("=/project")))
                mapped = mapped.Replace('\\','/');
            if (probe && mapped.Contains("importlib.metadata as md") && mapped.Contains("'executable':sys.executable"))
                mapped = mapped.Replace("'executable':sys.executable", "'executable':'" + self.Replace('\\','/').Replace("'", "\\'") + "'");
            cli.Add(mapped);
        }
        try {
            var start = new ProcessStartInfo(docker, String.Join(" ", cli.ConvertAll(Quote).ToArray()));
            start.UseShellExecute = false;
            using (var child = Process.Start(start)) {
                child.WaitForExit();
                if (integrationProbe && child.ExitCode == 124)
                    return Failure("The Python integration probe exceeded its container time limit.", child.ExitCode);
                if (child.ExitCode >= 125 && child.ExitCode <= 127)
                    return Failure("Docker could not run the Python container.", child.ExitCode);
                return child.ExitCode;
            }
        } catch (System.ComponentModel.Win32Exception) {
            return Failure("Docker could not be launched.", 98);
        }
    }
}
