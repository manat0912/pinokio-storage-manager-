param(
  [Parameter(Mandatory=$true)][ValidateSet('Probe','Watch')][string]$Operation,
  [string]$ProbeFile,
  [int]$CopyPid,
  [int]$OwnerPid
)

$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;

public static class StorageIo {
    const int BlockSize = 1024 * 1024;
    const uint NoBuffering = 0x20000000;
    const uint GenericRead = 0x80000000;
    const uint GenericWrite = 0x40000000;

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security,
        uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError=true)]
    static extern IntPtr VirtualAlloc(IntPtr address, UIntPtr size, uint type, uint protection);

    [DllImport("kernel32.dll")]
    static extern bool VirtualFree(IntPtr address, UIntPtr size, uint type);

    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool ReadFile(SafeFileHandle file, IntPtr buffer, int size, out int read, IntPtr overlapped);

    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool WriteFile(SafeFileHandle file, IntPtr buffer, int size, out int written, IntPtr overlapped);

    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool FlushFileBuffers(SafeFileHandle file);

    [StructLayout(LayoutKind.Sequential)]
    struct IoCounters {
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
    }

    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetProcessIoCounters(IntPtr process, out IoCounters counters);

    public static ulong WrittenBytes(IntPtr process) {
        IoCounters counters;
        if (!GetProcessIoCounters(process, out counters)) throw new Win32Exception();
        return counters.WriteBytes;
    }

    public static long[] Probe(string name) {
        // VirtualAlloc aligns the buffer for non-buffered file I/O.
        IntPtr buffer = VirtualAlloc(IntPtr.Zero, (UIntPtr)BlockSize, 0x3000, 0x04);
        if (buffer == IntPtr.Zero) throw new Win32Exception();
        try {
            var data = new byte[BlockSize];
            using (var random = RandomNumberGenerator.Create()) random.GetBytes(data);
            Marshal.Copy(data, 0, buffer, data.Length);
            var timer = new Stopwatch();
            int size = 0;
            using (var file = CreateFile(name, GenericWrite, 0, IntPtr.Zero, 1, NoBuffering, IntPtr.Zero)) {
                if (file.IsInvalid) throw new Win32Exception();
                timer.Start();
                // One outstanding request and at most 32 MiB, even on a fast drive.
                while (size < 32 * BlockSize && timer.ElapsedMilliseconds < 1200) {
                    int written;
                    if (!WriteFile(file, buffer, BlockSize, out written, IntPtr.Zero)) throw new Win32Exception();
                    if (written != BlockSize) throw new InvalidOperationException("Incomplete probe write");
                    size += written;
                }
                if (!FlushFileBuffers(file)) throw new Win32Exception();
                timer.Stop();
            }
            long writeRate = (long)(size / timer.Elapsed.TotalSeconds);

            int bytesRead = 0;
            using (var file = CreateFile(name, GenericRead, 0, IntPtr.Zero, 3, NoBuffering, IntPtr.Zero)) {
                if (file.IsInvalid) throw new Win32Exception();
                timer.Restart();
                while (bytesRead < size && timer.ElapsedMilliseconds < 1200) {
                    int read;
                    if (!ReadFile(file, buffer, BlockSize, out read, IntPtr.Zero)) throw new Win32Exception();
                    if (read != BlockSize) throw new InvalidOperationException("Incomplete probe read");
                    bytesRead += read;
                }
                timer.Stop();
            }
            return new long[] { (long)(bytesRead / timer.Elapsed.TotalSeconds), writeRate };
        } finally {
            VirtualFree(buffer, UIntPtr.Zero, 0x8000);
        }
    }
}
'@

if ($Operation -eq 'Probe') {
  try {
    $rates = [StorageIo]::Probe($ProbeFile)
    @{ read = $rates[0]; write = $rates[1] } | ConvertTo-Json -Compress
  } catch {
    $cause = $_.Exception.GetBaseException()
    @{ error = $cause.Message; code = $cause.NativeErrorCode } | ConvertTo-Json -Compress
  }
} else {
  $copy = [Diagnostics.Process]::GetProcessById($CopyPid)
  $owner = [Diagnostics.Process]::GetProcessById($OwnerPid)
  try {
    while (!$copy.HasExited -and !$owner.HasExited) {
      [Console]::WriteLine([StorageIo]::WrittenBytes($copy.Handle))
      Start-Sleep -Milliseconds 500
    }
  } finally {
    $copy.Dispose()
    $owner.Dispose()
  }
}
