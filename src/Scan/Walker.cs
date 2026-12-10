using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

namespace DiskCleaner.Scan
{
    /// <summary>
    /// 目录遍历回退路径（不需要管理员权限）。
    /// 核心：每个目录一次 GetFileInformationByHandleEx(FileIdExtdDirectoryInfo)，
    /// 一次拿全子项的名称、大小、磁盘占用、时间戳与 128 位文件 id —— 零 per-file syscall。
    /// 目录之间用工作队列并行枚举；树结点创建加锁，父结点必定先于子结点创建，
    /// 因此 Tree.Aggregate 的倒序遍历依然成立。
    /// </summary>
    public static class Walker
    {
        private const uint FILE_LIST_DIRECTORY_ = 0x00000001;
        private const uint FILE_SHARE_READ = 0x00000001;
        private const uint FILE_SHARE_WRITE = 0x00000002;
        private const uint FILE_SHARE_DELETE = 0x00000004;
        private const uint OPEN_EXISTING = 3;
        private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;

        private const int FileIdExtdDirectoryRestartInfo = 20;
        private const int FileIdExtdDirectoryInfo = 19;

        private const uint FILE_ATTRIBUTE_DIRECTORY = 0x00000010;
        private const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400;

        private const long FileTimeEpoch = 116444736000000000L;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafeFileHandle CreateFileW(
            string lpFileName, uint dwDesiredAccess, uint dwShareMode,
            IntPtr lpSecurityAttributes, uint dwCreationDisposition,
            uint dwFlagsAndAttributes, IntPtr hTemplateFile);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetFileInformationByHandleEx(
            SafeFileHandle hFile, int fileInformationClass,
            IntPtr lpFileInformation, uint dwBufferSize);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool GetVolumeInformationW(
            string lpRootPathName, StringBuilder lpVolumeNameBuffer, uint nVolumeNameSize,
            out uint lpVolumeSerialNumber, out uint lpMaximumComponentLength,
            out uint lpFileSystemFlags, StringBuilder lpFileSystemNameBuffer, uint nFileSystemNameSize);

        private sealed class Frame
        {
            public int NodeId;
            public string Path;
        }

        private struct Entry
        {
            public string Name;
            public long Size;
            public long Alloc;
            public long Mtime;
            public long IdLo;
            public byte Flags;      // Dir / Reparse
        }

        public static uint VolumeSerial(string root)
        {
            uint serial, maxComp, fsFlags;
            var name = new StringBuilder(260);
            var fs = new StringBuilder(260);
            if (!GetVolumeInformationW(root, name, 260, out serial, out maxComp, out fsFlags, fs, 260))
                return 0;
            return serial;
        }

        public static string LongPath(string p)
        {
            if (p == null) return null;
            if (p.StartsWith(@"\\?\")) return p;
            if (p.Length >= 248 && p.Length > 2 && p[1] == ':') return @"\\?\" + p;
            return p;
        }

        private static long ToUnixMs(long fileTime)
        {
            if (fileTime <= 0 || fileTime < FileTimeEpoch) return 0;
            return (fileTime - FileTimeEpoch) / 10000L;
        }

        /// <summary>扫描入口。root 形如 "C:\"。</summary>
        public static void Scan(ScanJob job)
        {
            Tree tree = job.Tree;
            string root = job.Root;
            uint serial = VolumeSerial(root);

            var seen = new Dictionary<FileId, bool>(1 << 16);
            var treeLock = new object();
            var queue = new Queue<Frame>();
            var workEvt = new AutoResetEvent(false);
            int pending = 1;

            queue.Enqueue(new Frame { NodeId = 0, Path = root });

            int workerCount = Math.Min(8, Math.Max(2, Environment.ProcessorCount));
            var threads = new Thread[workerCount];

            for (int w = 0; w < workerCount; w++)
            {
                var th = new Thread(delegate()
                {
                    var buffer = new byte[64 * 1024];
                    var entries = new List<Entry>(256);
                    while (true)
                    {
                        if (job.CancelRequested) return;

                        Frame f = null;
                        lock (queue) { if (queue.Count > 0) f = queue.Dequeue(); }

                        if (f == null)
                        {
                            if (Volatile.Read(ref pending) <= 0) return;
                            workEvt.WaitOne(30);
                            continue;
                        }

                        try { ProcessDir(job, tree, treeLock, seen, serial, queue, workEvt, ref pending, f, buffer, entries); }
                        catch (Exception ex)
                        {
                            lock (treeLock) { job.LastError = f.Path + " : " + ex.Message; }
                            Interlocked.Decrement(ref pending);
                            workEvt.Set();
                        }
                    }
                });
                th.IsBackground = true;
                th.Name = "walk-" + w;
                th.Start();
                threads[w] = th;
            }

            for (int i = 0; i < threads.Length; i++) threads[i].Join();

            if (job.CancelRequested) job.State = "cancelled";
        }

        private static void ProcessDir(
            ScanJob job, Tree tree, object treeLock, Dictionary<FileId, bool> seen,
            uint serial, Queue<Frame> queue, AutoResetEvent workEvt, ref int pending,
            Frame f, byte[] buffer, List<Entry> entries)
        {
            job.CurrentPath = f.Path;
            entries.Clear();

            string openPath = LongPath(f.Path);
            SafeFileHandle h = CreateFileW(
                openPath, FILE_LIST_DIRECTORY_, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, IntPtr.Zero);

            if (h.IsInvalid)
            {
                int err = Marshal.GetLastWin32Error();
                h.Dispose();
                Interlocked.Increment(ref job.UnreadableRaw);
                lock (treeLock)
                {
                    tree.Flags[f.NodeId] = (byte)(tree.Flags[f.NodeId] | NodeFlags.Unreadable);
                    job.LastError = f.Path + " (err " + err + ")";
                }
                Interlocked.Decrement(ref pending);
                workEvt.Set();
                return;
            }

            try
            {
                GCHandle pinned = GCHandle.Alloc(buffer, GCHandleType.Pinned);
                try
                {
                    IntPtr bufPtr = pinned.AddrOfPinnedObject();
                    bool restart = true;
                    while (true)
                    {
                        if (job.CancelRequested) return;

                        bool ok = GetFileInformationByHandleEx(
                            h, restart ? FileIdExtdDirectoryRestartInfo : FileIdExtdDirectoryInfo,
                            bufPtr, (uint)buffer.Length);
                        restart = false;

                        if (!ok)
                        {
                            int err = Marshal.GetLastWin32Error();
                            if (err != 18 && err != 0 && err != 5)
                            {
                                Interlocked.Increment(ref job.UnreadableRaw);
                                lock (treeLock) { job.LastError = f.Path + " (err " + err + ")"; }
                            }
                            break;
                        }

                        int off = 0;
                        while (true)
                        {
                            uint nextEntry = BitConverter.ToUInt32(buffer, off + 0);
                            long lastWrite = BitConverter.ToInt64(buffer, off + 24);
                            long endOfFile = BitConverter.ToInt64(buffer, off + 40);
                            long allocation = BitConverter.ToInt64(buffer, off + 48);
                            uint attrs = BitConverter.ToUInt32(buffer, off + 56);
                            uint nameBytes = BitConverter.ToUInt32(buffer, off + 60);
                            long idLo = BitConverter.ToInt64(buffer, off + 72);

                            int nameChars = (int)(nameBytes / 2);
                            if (nameChars > 0 && off + 88 + nameBytes <= buffer.Length)
                            {
                                // GetChars 的 count 是【字节数】不是字符数
                                string name = new string(Encoding.Unicode.GetChars(buffer, off + 88, (int)nameBytes));
                                if (name != "." && name != "..")
                                {
                                    var e = new Entry();
                                    e.Name = name;
                                    e.Mtime = ToUnixMs(lastWrite);
                                    e.IdLo = idLo;
                                    if ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0)
                                    {
                                        e.Flags = NodeFlags.Reparse;
                                        if ((attrs & FILE_ATTRIBUTE_DIRECTORY) != 0) e.Flags |= NodeFlags.Dir;
                                    }
                                    else if ((attrs & FILE_ATTRIBUTE_DIRECTORY) != 0)
                                    {
                                        e.Flags = NodeFlags.Dir;
                                    }
                                    else
                                    {
                                        e.Size = endOfFile;
                                        e.Alloc = allocation;
                                    }
                                    entries.Add(e);
                                }
                            }

                            if (nextEntry == 0) break;
                            off += (int)nextEntry;
                        }
                    }
                }
                finally { pinned.Free(); }
            }
            finally { h.Dispose(); }

            if (entries.Count == 0)
            {
                Interlocked.Decrement(ref pending);
                workEvt.Set();
                return;
            }

            // 加锁批量建结点：一次锁内完成整个目录，减少竞争
            var newDirs = new List<Frame>(8);
            long dedupedLinks = 0, dedupedBytes = 0;
            int reparseSkipped = 0;

            lock (treeLock)
            {
                for (int i = 0; i < entries.Count; i++)
                {
                    Entry e = entries[i];
                    if ((e.Flags & NodeFlags.Reparse) != 0)
                    {
                        tree.Add(f.NodeId, e.Name, 0, 0, e.Mtime, e.Flags);
                        reparseSkipped++;
                    }
                    else if ((e.Flags & NodeFlags.Dir) != 0)
                    {
                        int childId = tree.Add(f.NodeId, e.Name, 0, 0, e.Mtime, NodeFlags.Dir);
                        tree.FileIdLo[childId] = e.IdLo;
                        newDirs.Add(new Frame { NodeId = childId, Path = Combine(f.Path, e.Name) });
                    }
                    else
                    {
                        var key = new FileId { Serial = serial, Lo = e.IdLo, Hi = 0 };
                        bool dup = false;
                        if (e.IdLo != 0)
                        {
                            if (seen.ContainsKey(key)) dup = true;
                            else seen.Add(key, true);
                        }

                        long size = dup ? 0 : e.Size;
                        long alloc = dup ? 0 : e.Alloc;
                        byte fl = dup ? NodeFlags.HardLinkDup : (byte)0;
                        int fileNode = tree.Add(f.NodeId, e.Name, size, alloc, e.Mtime, fl);
                        tree.FileIdLo[fileNode] = e.IdLo;
                        if (dup) { dedupedLinks++; dedupedBytes += e.Size; }
                    }
                }
                job.Nodes = tree.Count;
            }

            // 出锁后再入队：入队前置递增，保证 pending 归零时确实没有后续工作
            for (int i = 0; i < newDirs.Count; i++)
            {
                Interlocked.Increment(ref pending);
                lock (queue) { queue.Enqueue(newDirs[i]); }
            }

            if (dedupedLinks > 0) Interlocked.Add(ref job.DedupedLinksRaw, dedupedLinks);
            if (dedupedBytes > 0) Interlocked.Add(ref job.DedupedBytesRaw, dedupedBytes);
            if (reparseSkipped > 0) Interlocked.Add(ref job.ReparseSkippedRaw, reparseSkipped);

            Interlocked.Decrement(ref pending);
            workEvt.Set();
        }

        private static string Combine(string parent, string name)
        {
            if (parent.Length > 0 && parent[parent.Length - 1] == '\\') return parent + name;
            return parent + "\\" + name;
        }
    }

    /// <summary>128 位文件 id + 卷序列号，硬链接去重键。</summary>
    public struct FileId : IEquatable<FileId>
    {
        public uint Serial;
        public long Lo;
        public long Hi;

        public bool Equals(FileId other)
        {
            return Serial == other.Serial && Lo == other.Lo && Hi == other.Hi;
        }

        public override bool Equals(object obj)
        {
            return obj is FileId && Equals((FileId)obj);
        }

        public override int GetHashCode()
        {
            unchecked
            {
                int h = (int)Serial;
                h = h * 397 ^ (int)Lo;
                h = h * 397 ^ (int)(Lo >> 32);
                h = h * 397 ^ (int)Hi;
                h = h * 397 ^ (int)(Hi >> 32);
                return h;
            }
        }
    }
}
