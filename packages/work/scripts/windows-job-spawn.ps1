$ErrorActionPreference = 'Stop'

$payloadText = [Environment]::GetEnvironmentVariable('ONNI_INTERNAL_TASK_JOB_PAYLOAD')
[Environment]::SetEnvironmentVariable('ONNI_INTERNAL_TASK_JOB_PAYLOAD', $null)
if (-not $payloadText) {
  [Console]::Error.WriteLine('onni-windows-job: missing launch payload')
  exit 125
}

try {
  $payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($payloadText)) | ConvertFrom-Json
  $launcherSource = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class OnniTaskJobLauncher {
    const uint CREATE_SUSPENDED = 0x00000004;
    const uint BELOW_NORMAL_PRIORITY_CLASS = 0x00004000;
    const uint CREATE_NO_WINDOW = 0x08000000;
    const uint STARTF_USESHOWWINDOW = 0x00000001;
    const uint STARTF_USESTDHANDLES = 0x00000100;
    const ushort SW_HIDE = 0;
    const uint INFINITE = 0xffffffff;
    const uint WAIT_OBJECT_0 = 0;
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfo {
        public uint cb;
        public IntPtr lpReserved;
        public IntPtr lpDesktop;
        public IntPtr lpTitle;
        public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public ushort wShowWindow, cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInformation {
        public IntPtr hProcess, hThread;
        public uint dwProcessId, dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimitInformation {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct IoCounters {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimitInformation {
        public BasicLimitInformation BasicLimitInformation;
        public IoCounters IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int informationClass, ref ExtendedLimitInformation information, uint length);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string applicationName, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string currentDirectory, ref StartupInfo startupInfo, out ProcessInformation processInformation);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetStdHandle(int standardHandle);

    static string Quote(string value) {
        if (value.Length > 0 && value.IndexOfAny(new char[] {' ', '\t', '\n', '\v', '"'}) < 0) return value;
        StringBuilder output = new StringBuilder();
        output.Append('"');
        int slashes = 0;
        foreach (char c in value) {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') {
                output.Append('\\', slashes * 2 + 1);
                output.Append('"');
                slashes = 0;
                continue;
            }
            output.Append('\\', slashes);
            slashes = 0;
            output.Append(c);
        }
        output.Append('\\', slashes * 2);
        output.Append('"');
        return output.ToString();
    }

    public static int Run(string file, string[] arguments, string currentDirectory) {
        IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObjectW failed");
        ProcessInformation process = new ProcessInformation();
        try {
            ExtendedLimitInformation limits = new ExtendedLimitInformation();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimitInformation))))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "SetInformationJobObject failed");

            StringBuilder commandLine = new StringBuilder(Quote(file));
            foreach (string argument in arguments) {
                commandLine.Append(' ');
                commandLine.Append(Quote(argument));
            }
            StartupInfo startup = new StartupInfo();
            startup.cb = (uint)Marshal.SizeOf(typeof(StartupInfo));
            startup.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
            startup.wShowWindow = SW_HIDE;
            startup.hStdInput = GetStdHandle(-10);
            startup.hStdOutput = GetStdHandle(-11);
            startup.hStdError = GetStdHandle(-12);
            const uint flags = CREATE_SUSPENDED | CREATE_NO_WINDOW;
            // A failed CreateProcessW returns no child or handles. Give it a private mutable
            // command line so a single retry without the priority hint sees the original argv.
            bool lowered = Environment.GetEnvironmentVariable("ONNI_CPU_LIMITS") != "0" &&
                CreateProcessW(file, new StringBuilder(commandLine.ToString()), IntPtr.Zero, IntPtr.Zero, true, flags | BELOW_NORMAL_PRIORITY_CLASS, IntPtr.Zero, currentDirectory, ref startup, out process);
            if (!lowered && !CreateProcessW(file, commandLine, IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, currentDirectory, ref startup, out process)) {
                int error = Marshal.GetLastWin32Error();
                throw new Win32Exception(error, "CreateProcessW failed (win32=" + error + ": " + new Win32Exception(error).Message + ")");
            }

            if (!AssignProcessToJobObject(job, process.hProcess)) {
                int error = Marshal.GetLastWin32Error();
                if (!TerminateProcess(process.hProcess, 125))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "Job assignment and cleanup of the suspended process failed");
                WaitForSingleObject(process.hProcess, 5000);
                throw new Win32Exception(error, "AssignProcessToJobObject failed; the run is blocked because its descendants cannot be owned");
            }
            if (ResumeThread(process.hThread) == 0xffffffff) {
                int error = Marshal.GetLastWin32Error();
                TerminateJobObject(job, 125);
                throw new Win32Exception(error, "ResumeThread failed");
            }
            uint wait = WaitForSingleObject(process.hProcess, INFINITE);
            if (wait != WAIT_OBJECT_0) throw new Win32Exception(Marshal.GetLastWin32Error(), "Waiting for the task process failed");
            uint exitCode;
            if (!GetExitCodeProcess(process.hProcess, out exitCode)) throw new Win32Exception(Marshal.GetLastWin32Error(), "GetExitCodeProcess failed");
            return unchecked((int)exitCode);
        }
        finally {
            if (process.hThread != IntPtr.Zero) CloseHandle(process.hThread);
            if (process.hProcess != IntPtr.Zero) CloseHandle(process.hProcess);
            CloseHandle(job);
        }
    }
}
'@
  Add-Type -TypeDefinition $launcherSource -Language CSharp
  $arguments = @($payload.args | ForEach-Object { [string]$_ })
  $exitCode = [OnniTaskJobLauncher]::Run([string]$payload.file, $arguments, [string]$payload.cwd)
  exit $exitCode
} catch {
  # spec 2026-11-20-windows-agent-launch-audit: preserve native errors without logging prompt argv.
  $reason = $_.Exception.GetBaseException().Message -replace '[\r\n]+', ' '
  $context = if ($payload) { " executable=$($payload.file) cwd=$($payload.cwd)" } else { '' }
  $context = $context -replace '[\r\n]+', ' '
  [Console]::Error.WriteLine("onni-windows-job: $reason$context")
  exit 125
}
