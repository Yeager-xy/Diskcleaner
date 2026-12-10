using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

internal static class Bench
{
    private const uint FO_DELETE = 3;
    private const ushort FOF_SILENT = 0x0004;
    private const ushort FOF_NOCONFIRMATION = 0x0010;
    private const ushort FOF_ALLOWUNDO = 0x0040;
    private const ushort FOF_NOERRORUI = 0x0400;
    private const ushort FOF_NOCONFIRMMKDIR = 0x0200;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct SHFILEOPSTRUCT
    {
        public IntPtr hwnd;
        public uint wFunc;
        [MarshalAs(UnmanagedType.LPWStr)] public string pFrom;
        [MarshalAs(UnmanagedType.LPWStr)] public string pTo;
        public ushort fFlags;
        public int fAnyOperationsAborted;
        public IntPtr hNameMappings;
        [MarshalAs(UnmanagedType.LPWStr)] public string lpszProgressTitle;
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHFileOperation(ref SHFILEOPSTRUCT op);

    private const int N = 300;

    private static List<string> MakeFiles(string dir)
    {
        if (Directory.Exists(dir)) Directory.Delete(dir, true);
        Directory.CreateDirectory(dir);
        var list = new List<string>(N);
        byte[] blob = new byte[1024];
        for (int i = 0; i < N; i++)
        {
            string p = Path.Combine(dir, "f" + i + ".tmp");
            File.WriteAllBytes(p, blob);
            list.Add(p);
        }
        return list;
    }

    private static int RecycleOne(string path)
    {
        var op = new SHFILEOPSTRUCT();
        op.wFunc = FO_DELETE;
        op.pFrom = path + "\0";
        op.fFlags = (ushort)(FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI | FOF_NOCONFIRMMKDIR);
        return SHFileOperation(ref op);
    }

    private static int RecycleBatch(IList<string> paths)
    {
        var sb = new System.Text.StringBuilder();
        for (int i = 0; i < paths.Count; i++) { sb.Append(paths[i]); sb.Append('\0'); }
        sb.Append('\0');
        var op = new SHFILEOPSTRUCT();
        op.wFunc = FO_DELETE;
        op.pFrom = sb.ToString();
        op.fFlags = (ushort)(FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI | FOF_NOCONFIRMMKDIR);
        return SHFileOperation(ref op);
    }

    private static void RunOnSta(Action a)
    {
        var t = new Thread(delegate() { a(); });
        t.SetApartmentState(ApartmentState.STA);
        t.Start();
        t.Join();
    }

    private static int Main()
    {
        Console.OutputEncoding = System.Text.Encoding.UTF8;
        string dir = Path.Combine(Path.GetTempPath(), "dcbench");

        List<string> files = MakeFiles(dir);
        var sw = Stopwatch.StartNew();
        int ok = 0;
        RunOnSta(delegate()
        {
            for (int i = 0; i < files.Count; i++) if (RecycleOne(files[i]) == 0) ok++;
        });
        sw.Stop();
        Console.WriteLine("逐条回收站 : " + N + " 个文件, " + sw.ElapsedMilliseconds + " ms  (成功 " + ok + ")");
        Console.WriteLine("            单条均摊 " + (sw.ElapsedMilliseconds / (double)N).ToString("0.0") + " ms");

        files = MakeFiles(dir);
        sw = Stopwatch.StartNew();
        int rc = -1;
        RunOnSta(delegate() { rc = RecycleBatch(files); });
        sw.Stop();
        int left = 0;
        for (int i = 0; i < files.Count; i++) if (File.Exists(files[i])) left++;
        Console.WriteLine("批量回收站 : " + N + " 个文件, " + sw.ElapsedMilliseconds + " ms  (rc=" + rc + ", 残留 " + left + ")");

        files = MakeFiles(dir);
        sw = Stopwatch.StartNew();
        for (int i = 0; i < files.Count; i++) File.Delete(files[i]);
        sw.Stop();
        Console.WriteLine("逐条永久删 : " + N + " 个文件, " + sw.ElapsedMilliseconds + " ms");

        files = MakeFiles(dir);
        sw = Stopwatch.StartNew();
        System.Threading.Tasks.Parallel.For(0, files.Count, delegate(int i) { try { File.Delete(files[i]); } catch { } });
        sw.Stop();
        Console.WriteLine("并行永久删 : " + N + " 个文件, " + sw.ElapsedMilliseconds + " ms");

        try { if (Directory.Exists(dir)) Directory.Delete(dir, true); } catch { }
        return 0;
    }
}
